/**
 * Plan in-major AI SDK bumps and, inside GitHub Actions, open the
 * compatibility pull request or the tracking issue.
 *
 * Local use stays read-only:
 *   node scripts/factory-ai-sdk.mjs plan
 *   node scripts/factory-ai-sdk.mjs self-test
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import semver from "semver";

const AI_SDK_NAME = /^(?:ai|@ai-sdk\/[^/]+)$/;
const FACTORY_BRANCH = /^factory\/ai-sdk-[0-9A-Za-z][0-9A-Za-z._+-]*$/;
const GIT_PLUS_PREFIX = /^git\+/;
const GIT_SUFFIX = /\.git$/;
const GITHUB_REPO = /github\.com[:/]([^/]+)\/([^/#]+)/;
const AI_SDK_SCOPE = /^@ai-sdk\//;
const UNSAFE_OUTPUT = /[\n\r%]/;
const GITHUB_REPOSITORY_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_BASE_BRANCH = /^[A-Za-z0-9._/-]+$/;
const PULL_URL = /\/pull\/(\d+)\s*$/;
const TRAILING_SPACE = /\s+$/u;
const TRACKING_TITLE = "factory: new AI SDK major or prerelease line available";
const CHECKS = [
  ["install", "pnpm install"],
  ["typecheck", "pnpm typecheck"],
  ["lint", "pnpm check:biome"],
  ["test", "pnpm test"],
  ["build", "pnpm build"],
];

function packageJsonPath(override) {
  if (override) {
    return override;
  }
  return fileURLToPath(new URL("../package.json", import.meta.url));
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function isPrerelease(version) {
  return semver.prerelease(version) != null;
}

function isStable(version) {
  return semver.valid(version) != null && !isPrerelease(version);
}

function comparePackageNames(left, right) {
  if (left === right) {
    return 0;
  }
  if (left === "ai") {
    return -1;
  }
  if (right === "ai") {
    return 1;
  }
  return left.localeCompare(right);
}

function readConcrete(name, spec) {
  if (typeof spec !== "string") {
    throw new Error(`${name} version must be a string`);
  }
  if (
    spec.startsWith("npm:") ||
    spec.startsWith("workspace:") ||
    spec.startsWith("file:") ||
    spec.startsWith("git:") ||
    spec.startsWith("github:") ||
    spec.startsWith("http:") ||
    spec.startsWith("https:")
  ) {
    throw new Error(`${name} spec ${spec} is not a registry version`);
  }
  if (semver.valid(spec) === spec) {
    return { version: spec, exact: true };
  }
  if (semver.validRange(spec)) {
    const minimum = semver.minVersion(spec);
    if (!minimum) {
      throw new Error(`${name} spec ${spec} has no minimum version`);
    }
    return { version: minimum.version, exact: false };
  }
  throw new Error(`${name} spec ${spec} is not a supported version`);
}

function pinFromPackageJson(packageJson, name) {
  const dependencySpec = packageJson.dependencies?.[name];
  const devSpec = packageJson.devDependencies?.[name];
  const peerSpec = packageJson.peerDependencies?.[name] ?? null;
  const spec = dependencySpec ?? devSpec ?? null;
  let section = null;
  if (dependencySpec) {
    section = "dependencies";
  } else if (devSpec) {
    section = "devDependencies";
  }
  if (spec == null) {
    const peer = readConcrete(name, peerSpec);
    return {
      name,
      version: peer.version,
      major: semver.major(peer.version),
      spec: null,
      section: null,
      peerSpec,
      editable: false,
    };
  }
  const concrete = readConcrete(name, spec);
  return {
    name,
    version: concrete.version,
    major: semver.major(concrete.version),
    spec,
    section,
    peerSpec,
    editable: concrete.exact,
  };
}

function collectPins(packageJson) {
  const names = new Set();
  for (const section of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
  ]) {
    for (const name of Object.keys(packageJson[section] ?? {})) {
      if (AI_SDK_NAME.test(name)) {
        names.add(name);
      }
    }
  }
  return [...names]
    .sort(comparePackageNames)
    .map((name) => pinFromPackageJson(packageJson, name));
}

function publishedVersions(packument) {
  const versions = [];
  for (const key of Object.keys(packument?.versions ?? {})) {
    const version = semver.valid(key);
    if (version) {
      versions.push(version);
    }
  }
  return versions;
}

function versionsInMajor(versions, major) {
  return versions.filter((version) => semver.major(version) === major);
}

function stableVersions(versions) {
  return versions.filter((version) => isStable(version));
}

function maxVersion(versions) {
  let best = null;
  for (const version of versions) {
    if (best == null || semver.gt(version, best)) {
      best = version;
    }
  }
  return best;
}

function rangeAllows(range, version) {
  return semver.satisfies(version, range, {
    includePrerelease: isPrerelease(version),
  });
}

function selectBumpTarget(pin, versions, includePrerelease) {
  const inMajor = versionsInMajor(versions, pin.major);
  const pool = includePrerelease ? inMajor : stableVersions(inMajor);
  return maxVersion(pool);
}

function describeDecision(pin, target, includePrerelease) {
  if (!target) {
    return { bumpTo: null, decision: "no published version in this major" };
  }
  if (!pin.editable) {
    return peerOnlyDecision(pin, target);
  }
  if (pin.peerSpec && !rangeAllows(pin.peerSpec, target)) {
    return {
      bumpTo: null,
      decision: `keep ${pin.version} (peer range ${pin.peerSpec} does not allow ${target})`,
    };
  }
  if (!semver.gt(target, pin.version)) {
    return { bumpTo: null, decision: "already current" };
  }
  if (semver.valid(pin.spec) !== pin.spec) {
    return {
      bumpTo: null,
      decision: `keep ${pin.spec} (only exact pins are rewritten)`,
    };
  }
  if (isPrerelease(target) && !includePrerelease) {
    return { bumpTo: null, decision: "already current" };
  }
  return { bumpTo: target, decision: `bump to ${target}` };
}

function peerOnlyDecision(pin, target) {
  if (pin.peerSpec && rangeAllows(pin.peerSpec, target)) {
    if (semver.eq(target, pin.version)) {
      return { bumpTo: null, decision: "already current" };
    }
    return {
      bumpTo: null,
      decision: `peer range ${pin.peerSpec} already allows ${target}`,
    };
  }
  return {
    bumpTo: null,
    decision: `no exact pin to edit (peer ${pin.peerSpec ?? "unset"})`,
  };
}

function trimSlashes(value) {
  let result = value;
  while (result.startsWith("/")) {
    result = result.slice(1);
  }
  while (result.endsWith("/")) {
    result = result.slice(0, -1);
  }
  return result;
}

function githubBlobChangelog(repository) {
  const url = typeof repository === "string" ? repository : repository?.url;
  if (!url) {
    return null;
  }
  const cleaned = url.replace(GIT_PLUS_PREFIX, "").replace(GIT_SUFFIX, "");
  const match = cleaned.match(GITHUB_REPO);
  if (!match) {
    return null;
  }
  const directory =
    repository && typeof repository === "object"
      ? (repository.directory ?? "")
      : "";
  const folder = trimSlashes(String(directory));
  const changelog = folder ? `${folder}/CHANGELOG.md` : "CHANGELOG.md";
  return `https://github.com/${match[1]}/${match[2]}/blob/HEAD/${changelog}`;
}

function changelogUrl(name, packument, version) {
  const repository =
    packument.versions?.[version]?.repository ?? packument.repository ?? null;
  return (
    githubBlobChangelog(repository) ??
    `https://www.npmjs.com/package/${name}/v/${version}`
  );
}

function normalizeDistTags(distTags) {
  const normalized = {};
  for (const [tag, raw] of Object.entries(distTags ?? {})) {
    normalized[tag] = semver.valid(raw) ?? String(raw);
  }
  return normalized;
}

function sortedTagEntries(distTags) {
  return Object.entries(distTags).sort(([left], [right]) => {
    if (left === "latest") {
      return -1;
    }
    if (right === "latest") {
      return 1;
    }
    return left.localeCompare(right);
  });
}

function tagResult(tag, version, action, reason) {
  return { tag, version, action, reason };
}

function describePrereleaseTag(input, parsed) {
  const { tag, version, pin, latestSameMajor, includePrerelease } = input;
  if (!semver.gt(version, pin.version)) {
    return tagResult(
      tag,
      version,
      "ignore",
      "prerelease is not newer than the pin"
    );
  }
  if (parsed.major === pin.major && includePrerelease) {
    return tagResult(
      tag,
      version,
      "ignore",
      "prerelease opt-in uses the highest in-major version"
    );
  }
  const behindStable =
    parsed.major === pin.major &&
    latestSameMajor &&
    !semver.gt(version, latestSameMajor);
  if (behindStable) {
    return tagResult(
      tag,
      version,
      "ignore",
      "prerelease is not ahead of the latest stable release in this major"
    );
  }
  const reason =
    parsed.major > pin.major
      ? "prerelease of a newer major"
      : "newer prerelease inside the supported major";
  return tagResult(tag, version, "track", reason);
}

function describeTag(input) {
  const { tag, version, pin, bumpTo } = input;
  if (semver.valid(version) == null) {
    return tagResult(tag, version, "ignore", "invalid version");
  }
  if (bumpTo && version === bumpTo) {
    return tagResult(tag, version, "bump", "selected in-major bump");
  }
  const parsed = semver.parse(version);
  if (parsed.major < pin.major) {
    return tagResult(tag, version, "ignore", "older major");
  }
  if (parsed.prerelease.length > 0) {
    return describePrereleaseTag(input, parsed);
  }
  if (parsed.major > pin.major) {
    return tagResult(tag, version, "track", "newer stable major");
  }
  if (semver.gt(version, pin.version)) {
    return tagResult(
      tag,
      version,
      "ignore",
      unselectedStableReason(bumpTo, input.decision)
    );
  }
  return tagResult(tag, version, "ignore", "not newer than the pin");
}

function unselectedStableReason(bumpTo, decision) {
  if (bumpTo) {
    return `not the selected bump (${bumpTo})`;
  }
  return decision || "in-major release was not selected";
}

function describeTags(
  distTags,
  versions,
  pin,
  bumpTo,
  latestSameMajor,
  includePrerelease,
  decision
) {
  const results = [];
  for (const [tag, version] of sortedTagEntries(distTags)) {
    if (semver.valid(version) && !versions.includes(version)) {
      results.push(
        tagResult(tag, version, "ignore", "not in the version list")
      );
      continue;
    }
    results.push(
      describeTag({
        tag,
        version,
        pin,
        bumpTo,
        latestSameMajor,
        includePrerelease,
        decision,
      })
    );
  }
  return results;
}

function tagsPointingAt(distTags, version) {
  const tags = [];
  for (const [tag, tagged] of Object.entries(distTags)) {
    if (tagged === version) {
      tags.push(tag);
    }
  }
  return tags.sort();
}

function trackingItem(pin, packument, version, kind, tags) {
  return {
    name: pin.name,
    pinned: pin.version,
    major: pin.major,
    version,
    kind,
    tags,
    changelogUrl: changelogUrl(pin.name, packument, version),
  };
}

function higherStableMajors(pin, versions) {
  const byMajor = new Map();
  for (const version of stableVersions(versions)) {
    const major = semver.major(version);
    if (major <= pin.major) {
      continue;
    }
    const current = byMajor.get(major);
    if (current == null || semver.gt(version, current)) {
      byMajor.set(major, version);
    }
  }
  return [...byMajor.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([, version]) => version);
}

function shouldTrackPrerelease(
  version,
  pin,
  versions,
  latestSameMajor,
  includePrerelease
) {
  if (!(isPrerelease(version) && semver.gt(version, pin.version))) {
    return false;
  }
  const major = semver.major(version);
  if (major < pin.major) {
    return false;
  }
  if (major === pin.major) {
    if (includePrerelease) {
      return false;
    }
    return !(latestSameMajor && !semver.gt(version, latestSameMajor));
  }
  const stable = maxVersion(stableVersions(versionsInMajor(versions, major)));
  return !(stable && !semver.gt(version, stable));
}

function collectTracking(input) {
  const {
    pin,
    versions,
    distTags,
    packument,
    includePrerelease,
    latestSameMajor,
  } = input;
  const items = higherStableMajors(pin, versions).map((version) =>
    trackingItem(
      pin,
      packument,
      version,
      "major",
      tagsPointingAt(distTags, version)
    )
  );
  for (const [tag, version] of Object.entries(distTags)) {
    if (tag === "latest" && isStable(version)) {
      continue;
    }
    if (!versions.includes(version)) {
      continue;
    }
    if (
      !shouldTrackPrerelease(
        version,
        pin,
        versions,
        latestSameMajor,
        includePrerelease
      )
    ) {
      continue;
    }
    items.push(trackingItem(pin, packument, version, "prerelease", [tag]));
  }
  return mergeTracking(items);
}

function mergeTracking(items) {
  const byKey = new Map();
  for (const item of items) {
    const key = `${item.kind}|${item.name}|${item.version}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...item, tags: [...item.tags] });
      continue;
    }
    for (const tag of item.tags) {
      if (!existing.tags.includes(tag)) {
        existing.tags.push(tag);
      }
    }
    existing.tags.sort();
  }
  return [...byKey.values()].sort(compareTracking);
}

function kindOrder(kind) {
  if (kind === "major") {
    return 0;
  }
  return 1;
}

function compareTracking(left, right) {
  const byName = comparePackageNames(left.name, right.name);
  if (byName !== 0) {
    return byName;
  }
  const byKind = kindOrder(left.kind) - kindOrder(right.kind);
  if (byKind !== 0) {
    return byKind;
  }
  return semver.compare(left.version, right.version);
}

function planPackage(pin, packument, includePrerelease) {
  if (!packument || typeof packument.versions !== "object") {
    throw new Error(`npm packument for ${pin.name} has no versions`);
  }
  const versions = publishedVersions(packument);
  const distTags = normalizeDistTags(packument["dist-tags"]);
  const latestSameMajor = maxVersion(
    stableVersions(versionsInMajor(versions, pin.major))
  );
  const target = selectBumpTarget(pin, versions, includePrerelease);
  const decision = describeDecision(pin, target, includePrerelease);
  const focus = decision.bumpTo ?? latestSameMajor ?? pin.version;
  const bump = decision.bumpTo
    ? {
        name: pin.name,
        section: pin.section,
        from: pin.spec,
        to: decision.bumpTo,
        changelogUrl: changelogUrl(pin.name, packument, decision.bumpTo),
      }
    : null;
  return {
    entry: {
      name: pin.name,
      section: pin.section,
      pinned: pin.version,
      major: pin.major,
      spec: pin.spec,
      peerSpec: pin.peerSpec,
      latestSameMajor,
      bumpTo: decision.bumpTo,
      decision: decision.decision,
      changelogUrl: changelogUrl(pin.name, packument, focus),
      tags: describeTags(
        distTags,
        versions,
        pin,
        decision.bumpTo,
        latestSameMajor,
        includePrerelease,
        decision.decision
      ),
    },
    bump,
    tracking: collectTracking({
      pin,
      versions,
      distTags,
      packument,
      includePrerelease,
      latestSameMajor,
    }),
  };
}

function isFactoryBranch(branch) {
  return FACTORY_BRANCH.test(branch);
}

function factoryBranch(bumps, packages) {
  const aiBump = bumps.find((bump) => bump.name === "ai");
  if (aiBump) {
    return `factory/ai-sdk-${aiBump.to}`;
  }
  if (bumps.length === 1) {
    const short = bumps[0].name.replace(AI_SDK_SCOPE, "");
    return `factory/ai-sdk-${short}-${bumps[0].to}`;
  }
  const ai = packages.find((pkg) => pkg.name === "ai");
  if (ai) {
    return `factory/ai-sdk-${ai.pinned}-deps`;
  }
  return "factory/ai-sdk-deps";
}

function pullRequestTitle(bumps) {
  const ai = bumps.find((bump) => bump.name === "ai");
  if (ai) {
    return `chore(factory): bump AI SDK to ai@${ai.to}`;
  }
  return "chore(factory): bump AI SDK packages within the supported major";
}

function buildPlan(packageJson, registries, options) {
  const pins = collectPins(packageJson);
  if (pins.length === 0) {
    throw new Error("package.json has no ai or @ai-sdk/* dependencies");
  }
  const includePrerelease = options.includePrerelease === true;
  const planned = pins.map((pin) =>
    planPackage(pin, registries[pin.name], includePrerelease)
  );
  const packages = planned.map((item) => item.entry);
  const bumps = planned
    .map((item) => item.bump)
    .filter((bump) => bump != null)
    .sort((left, right) => comparePackageNames(left.name, right.name));
  const tracking = mergeTracking(planned.flatMap((item) => item.tracking));
  const branch = bumps.length > 0 ? factoryBranch(bumps, packages) : null;
  if (branch && !isFactoryBranch(branch)) {
    throw new Error(`refusing branch name ${branch}`);
  }
  const prTitle = bumps.length > 0 ? pullRequestTitle(bumps) : null;
  return {
    includePrerelease,
    now: options.now ?? new Date().toISOString(),
    packages,
    bumps,
    tracking,
    branch,
    prTitle,
    commitMessage: prTitle,
  };
}

function explain(plan) {
  const lines = [
    "AI SDK factory plan",
    "files: unchanged",
    `prereleases: ${plan.includePrerelease ? "on" : "off"}`,
    `packages: ${plan.packages.length}`,
    "",
  ];
  for (const pkg of plan.packages) {
    lines.push(packageLines(pkg));
  }
  lines.push("result:");
  lines.push(`  branch: ${plan.branch ?? "none"}`);
  lines.push(`  pull request: ${plan.prTitle ?? "none"}`);
  if (plan.bumps.length === 0) {
    lines.push("  bumps: none");
  } else {
    lines.push("  bumps:");
    for (const bump of plan.bumps) {
      lines.push(`    ${bump.name} ${bump.from} -> ${bump.to}`);
    }
  }
  if (plan.tracking.length === 0) {
    lines.push("  tracking issue: none");
  } else {
    lines.push("  tracking issue:");
    for (const item of plan.tracking) {
      const tags = item.tags.length > 0 ? item.tags.join(",") : "untagged";
      lines.push(
        `    ${item.kind} ${item.name}@${item.version} (${tags}) ${item.changelogUrl}`
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

function packageLines(pkg) {
  const where = pkg.section ?? "peerDependencies";
  const lines = [
    pkg.name,
    `  pin: ${pkg.pinned} (${where}, major ${pkg.major})`,
    `  latest stable in this major: ${pkg.latestSameMajor ?? "none"}`,
    `  decision: ${pkg.decision}`,
    `  changelog: ${pkg.changelogUrl}`,
    "  dist-tags:",
  ];
  for (const tag of pkg.tags) {
    lines.push(`    ${tag.tag} ${tag.version} — ${tag.action}: ${tag.reason}`);
  }
  return lines.join("\n");
}

function outcomeLabel(value) {
  switch (value) {
    case "success":
    case "pass":
      return "pass";
    case "failure":
    case "fail":
      return "fail";
    case "skipped":
      return "skipped";
    case "cancelled":
      return "cancelled";
    default:
      return value || "unknown";
  }
}

function fence(text) {
  return ["```text", text.replaceAll("```", "'''"), "```"].join("\n");
}

function failureBlocks(results) {
  const blocks = [];
  for (const [key] of CHECKS) {
    if (outcomeLabel(results[key]) !== "fail") {
      continue;
    }
    const log = results.logs?.[key];
    if (!log) {
      continue;
    }
    blocks.push(
      [
        "<details>",
        `<summary>${key}</summary>`,
        "",
        fence(log),
        "</details>",
      ].join("\n")
    );
  }
  return blocks.join("\n\n");
}

function renderPullRequest(plan, results, extras = {}) {
  const rows = plan.bumps.map(
    (bump) =>
      `| \`${bump.name}\` | ${bump.from} | [${bump.to}](${bump.changelogUrl}) |`
  );
  const checks = CHECKS.map(
    ([key, command]) =>
      `| ${key} | \`${command}\` | ${outcomeLabel(results[key])} |`
  );
  const lines = [
    "## AI SDK compatibility bump",
    "",
    "Opened by the AI SDK factory. It rewrites exact `ai` and `@ai-sdk/*` pins inside the major already declared in `package.json`. Merge it manually if the bump looks right.",
    "",
    "| Package | From | To |",
    "| --- | --- | --- |",
    ...rows,
    "",
    "### Checks",
    "",
    "These commands ran in the factory workflow. A pull request opened with the default `GITHUB_TOKEN` does not start other workflows.",
    "",
    "| Check | Command | Result |",
    "| --- | --- | --- |",
    ...checks,
  ];
  const failures = failureBlocks(results);
  if (failures) {
    lines.push("", "### Failure output", "", failures);
  }
  if (plan.tracking.length > 0) {
    lines.push(
      "",
      "A newer major or prerelease is recorded on the issue " +
        `\`${TRACKING_TITLE}\`, with changelog links. That line is not part of this bump.`
    );
  }
  lines.push(
    "",
    "The factory does not add a changeset. Merging updates `package.json`, so the existing release workflow may start; publishing still happens only when a changeset is released.",
    "",
    `Branch \`${plan.branch}\`. Recorded at ${plan.now}.`
  );
  if (extras.runUrl) {
    lines.push("", `Factory run: ${extras.runUrl}`);
  }
  return `${lines.join("\n")}\n`;
}

function trackingFingerprint(tracking) {
  return tracking
    .map((item) => {
      const tags = [...item.tags].sort().join("+");
      return `${item.kind}|${item.name}|${item.version}|${tags}`;
    })
    .sort()
    .join(",");
}

function trackingMarker(tracking) {
  const digest = createHash("sha256")
    .update(trackingFingerprint(tracking))
    .digest("hex");
  return `<!-- factory-tracking:${digest} -->`;
}

function kindLabel(item) {
  if (item.tags.length === 0) {
    return item.kind;
  }
  return `${item.kind} (${item.tags.join(", ")})`;
}

function renderIssue(plan) {
  const rows = plan.tracking.map(
    (item) =>
      `| \`${item.name}\` | ${item.pinned} (${item.major}.x) | ${item.version} | ${kindLabel(item)} | [changelog](${item.changelogUrl}) |`
  );
  return [
    "## AI SDK line outside the supported range",
    "",
    "The factory leaves these releases outside the compatibility pull request. Supported majors stay on the versions pinned in `package.json`. A new major stays on this issue. A prerelease is bumped only when someone runs the workflow with that option, and only inside the current major.",
    "",
    trackingMarker(plan.tracking),
    "",
    "| Package | Pinned | Available | Kind | Changelog |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
    `Recorded at ${plan.now}.`,
    "",
    "Closing this issue acknowledges this set. The factory opens a new issue when the set changes, and it leaves this one closed.",
    "",
  ].join("\n");
}

function applyBumps(packageJson, bumps, options = {}) {
  const includePrerelease = options.includePrerelease === true;
  const next = structuredClone(packageJson);
  for (const bump of bumps) {
    const from = semver.parse(bump.from);
    const to = semver.parse(bump.to);
    if (!(from && to)) {
      throw new Error(`invalid bump for ${bump.name}`);
    }
    if (from.major !== to.major) {
      throw new Error(
        `refusing to cross majors for ${bump.name}: ${bump.from} -> ${bump.to}`
      );
    }
    if (to.prerelease.length > 0 && !includePrerelease) {
      throw new Error(`refusing prerelease ${bump.to} for ${bump.name}`);
    }
    if (!semver.gt(to, from)) {
      throw new Error(`refusing non-upgrade for ${bump.name}`);
    }
    const section = next[bump.section];
    if (!section || section[bump.name] !== bump.from) {
      throw new Error(
        `expected ${bump.section}["${bump.name}"] to be ${bump.from}`
      );
    }
    section[bump.name] = bump.to;
  }
  return next;
}

function githubOutput(plan) {
  const branch = plan.branch ?? "";
  const message = plan.commitMessage ?? "";
  if (branch && !isFactoryBranch(branch)) {
    throw new Error(`unsafe branch ${branch}`);
  }
  const rows = [
    ["has_bumps", plan.bumps.length > 0 ? "true" : "false"],
    ["has_tracking", plan.tracking.length > 0 ? "true" : "false"],
    ["branch", branch],
    ["commit_message", message],
  ];
  return `${rows
    .map(([key, value]) => {
      if (UNSAFE_OUTPUT.test(value)) {
        throw new Error("refusing unsafe GitHub output");
      }
      return `${key}=${value}`;
    })
    .join("\n")}\n`;
}

function includePrereleaseFlag(args) {
  if (args["include-prerelease"] === true) {
    return true;
  }
  const value = process.env.FACTORY_INCLUDE_PRERELEASE;
  return value === "true" || value === "1";
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      args._.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = argv[index + 1];
    if (next == null || next.startsWith("--")) {
      args[key] = true;
      continue;
    }
    index += 1;
    assignArg(args, key, next);
  }
  return args;
}

function assignArg(args, key, value) {
  const current = args[key];
  if (current == null) {
    args[key] = value;
    return;
  }
  if (Array.isArray(current)) {
    current.push(value);
    return;
  }
  args[key] = [current, value];
}

function asList(value) {
  if (value == null) {
    return [];
  }
  if (Array.isArray(value)) {
    return value;
  }
  return [value];
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function fetchPackument(name) {
  const url = `https://registry.npmjs.org/${encodeURIComponent(name)}`;
  let failure = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(url, {
      headers: {
        accept: "application/json",
        "user-agent": "ai-sdk-tool-factory",
      },
      signal: AbortSignal.timeout(60_000),
    });
    if (response.ok) {
      return response.json();
    }
    failure = new Error(
      `npm registry ${name} returned HTTP ${response.status}`
    );
    if (response.status !== 429 && response.status !== 503) {
      throw failure;
    }
    await delay(2000);
  }
  throw failure;
}

async function fetchRegistries(pins) {
  const pairs = await Promise.all(
    pins.map(async (pin) => [pin.name, await fetchPackument(pin.name)])
  );
  return Object.fromEntries(pairs);
}

function assertActions() {
  if (process.env.FACTORY_DRY_RUN === "true") {
    throw new Error("refusing to sync during a dry run");
  }
  if (process.env.GITHUB_ACTIONS !== "true") {
    throw new Error(
      "sync commands run only inside GitHub Actions. Local runs stay read-only."
    );
  }
}

function repositorySlug() {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!(repo && GITHUB_REPOSITORY_SLUG.test(repo))) {
    throw new Error("GITHUB_REPOSITORY must be owner/name");
  }
  return repo;
}

function gh(args) {
  return execFileSync("gh", ["--repo", repositorySlug(), ...args], {
    encoding: "utf8",
    env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    stdio: ["ignore", "pipe", "inherit"],
  });
}

function withBodyFile(body, run) {
  const directory = mkdtempSync(join(tmpdir(), "factory-ai-sdk-"));
  const file = join(directory, "body.md");
  try {
    writeFileSync(file, body);
    return run(file);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function listIssues() {
  const raw = gh([
    "api",
    "--paginate",
    `repos/${repositorySlug()}/issues?state=all&per_page=100`,
    "--jq",
    "map(select(.pull_request == null) | {number,title,state}) | .[]",
  ]);
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

function readIssue(number) {
  return JSON.parse(
    gh(["issue", "view", String(number), "--json", "number,title,state,body"])
  );
}

const CLEARED_MARKER = "<!-- factory-tracking:cleared -->";

function renderClearedIssue(now) {
  return [
    "## AI SDK line outside the supported range",
    "",
    "The factory no longer sees a newer major, or a prerelease ahead of the pinned line. This tracker is closed.",
    "",
    CLEARED_MARKER,
    "",
    `Recorded at ${now}.`,
    "",
    "A later run opens a new issue if a line outside the pinned major is ahead again.",
    "",
  ].join("\n");
}

function listOpenTrackingIssues() {
  const raw = gh([
    "issue",
    "list",
    "--state",
    "open",
    "--limit",
    "100",
    "--json",
    "number,title,state",
  ]);
  return JSON.parse(raw)
    .filter((issue) => issue.title === TRACKING_TITLE)
    .sort((left, right) => left.number - right.number);
}

function closeClearedTracking(plan) {
  const open = listOpenTrackingIssues();
  if (open.length === 0) {
    console.log("No major or prerelease line to track.");
    return;
  }
  const body = renderClearedIssue(plan.now);
  for (const issue of open) {
    withBodyFile(body, (file) => {
      gh(["issue", "edit", String(issue.number), "--body-file", file]);
    });
    gh([
      "issue",
      "close",
      String(issue.number),
      "--reason",
      "completed",
      "--comment",
      "Nothing outside the pinned major is ahead of this repo anymore, so this tracker is closed.",
    ]);
    console.log(`Closed tracking issue #${issue.number}.`);
  }
}

function syncIssue(plan) {
  assertActions();
  if (plan.tracking.length === 0) {
    closeClearedTracking(plan);
    return;
  }
  const marker = trackingMarker(plan.tracking);
  const body = renderIssue(plan);
  const matches = listIssues().filter(
    (issue) => issue.title === TRACKING_TITLE
  );
  const open = matches
    .filter((issue) => issue.state === "open" || issue.state === "OPEN")
    .sort((left, right) => left.number - right.number);
  if (open.length > 0) {
    updateOpenIssue(open[0].number, marker, body);
    return;
  }
  for (const issue of matches) {
    const full = readIssue(issue.number);
    if ((full.body ?? "").includes(marker)) {
      console.log(`Closed issue #${issue.number} already recorded this set.`);
      return;
    }
  }
  const url = withBodyFile(body, (file) =>
    gh(["issue", "create", "--title", TRACKING_TITLE, "--body-file", file])
  );
  console.log(url.trim());
}

function updateOpenIssue(number, marker, body) {
  const full = readIssue(number);
  if ((full.body ?? "").includes(marker)) {
    console.log(`Tracking issue #${number} already matches.`);
    return;
  }
  withBodyFile(body, (file) => {
    gh(["issue", "edit", String(number), "--body-file", file]);
  });
  console.log(`Updated tracking issue #${number}.`);
}

function assertBaseBranch(base, branch) {
  if (!SAFE_BASE_BRANCH.test(base) || base.includes("..")) {
    throw new Error(`unsafe base branch ${base}`);
  }
  if (base === branch || isFactoryBranch(base)) {
    throw new Error(`refusing base branch ${base}`);
  }
}

function currentRunUrl() {
  const server = process.env.GITHUB_SERVER_URL;
  const repo = process.env.GITHUB_REPOSITORY;
  const runId = process.env.GITHUB_RUN_ID;
  if (!(server && repo && runId)) {
    return null;
  }
  return `${server}/${repo}/actions/runs/${runId}`;
}

function listOpenPulls() {
  return JSON.parse(
    gh([
      "pr",
      "list",
      "--state",
      "open",
      "--limit",
      "100",
      "--json",
      "number,headRefName,title",
    ])
  );
}

function pullNumberFromUrl(url) {
  const match = url.match(PULL_URL);
  if (!match) {
    throw new Error(`unexpected pull request url ${url}`);
  }
  return Number(match[1]);
}

function syncPullRequest(plan, results) {
  assertActions();
  if (!plan.branch || plan.bumps.length === 0) {
    throw new Error("the plan has no pull request to open");
  }
  if (!isFactoryBranch(plan.branch)) {
    throw new Error(`refusing branch ${plan.branch}`);
  }
  const base = process.env.DEFAULT_BRANCH || "main";
  assertBaseBranch(base, plan.branch);
  const body = renderPullRequest(plan, results, { runUrl: currentRunUrl() });
  const open = listOpenPulls().filter((pull) =>
    String(pull.headRefName).startsWith("factory/ai-sdk-")
  );
  const current = open.find((pull) => pull.headRefName === plan.branch);
  const number = current
    ? updatePull(current.number, plan.prTitle, body)
    : createPull(base, plan.branch, plan.prTitle, body);
  for (const pull of open) {
    if (pull.number === number) {
      continue;
    }
    gh([
      "pr",
      "close",
      String(pull.number),
      "--comment",
      `Superseded by #${number}. The factory keeps a single open AI SDK compatibility pull request.`,
    ]);
    console.log(`Closed superseded pull request #${pull.number}.`);
  }
}

function updatePull(number, title, body) {
  withBodyFile(body, (file) => {
    gh(["pr", "edit", String(number), "--title", title, "--body-file", file]);
  });
  console.log(`Updated pull request #${number}.`);
  return number;
}

function createPull(base, branch, title, body) {
  const url = withBodyFile(body, (file) =>
    gh([
      "pr",
      "create",
      "--base",
      base,
      "--head",
      branch,
      "--title",
      title,
      "--body-file",
      file,
    ])
  );
  const number = pullNumberFromUrl(url);
  console.log(url.trim());
  return number;
}

function tail(text) {
  const lines = text.replace(TRAILING_SPACE, "").split("\n").slice(-40);
  return lines.join("\n").slice(-4000);
}

function writeResults(args) {
  if (!args.out) {
    throw new Error("write-results requires --out");
  }
  const logs = {};
  for (const entry of asList(args.log)) {
    const splitAt = entry.indexOf("=");
    if (splitAt === -1) {
      throw new Error(`bad --log ${entry}`);
    }
    const name = entry.slice(0, splitAt);
    const file = entry.slice(splitAt + 1);
    if (!existsSync(file)) {
      continue;
    }
    logs[name] = tail(readFileSync(file, "utf8"));
  }
  const results = {
    install: args.install ?? "skipped",
    typecheck: args.typecheck ?? "skipped",
    lint: args.lint ?? "skipped",
    test: args.test ?? "skipped",
    build: args.build ?? "skipped",
    logs,
  };
  writeFileSync(args.out, `${JSON.stringify(results, null, 2)}\n`);
}

function applyPlan(plan) {
  if (plan.bumps.length === 0) {
    throw new Error("the plan has no bumps to apply");
  }
  const path = packageJsonPath();
  const original = readJson(path);
  const next = applyBumps(original, plan.bumps, {
    includePrerelease: plan.includePrerelease,
  });
  if (JSON.stringify(next) === JSON.stringify(original)) {
    throw new Error("plan has no package.json edits");
  }
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
}

function verifyPlan(plan) {
  const head = JSON.parse(
    execFileSync("git", ["show", "HEAD:package.json"], { encoding: "utf8" })
  );
  const expected = applyBumps(head, plan.bumps, {
    includePrerelease: plan.includePrerelease,
  });
  const current = readJson(packageJsonPath());
  if (JSON.stringify(current) !== JSON.stringify(expected)) {
    throw new Error("package.json no longer matches the planned AI SDK bumps");
  }
}

function requirePlan(args) {
  if (!args.plan) {
    throw new Error("this command requires --plan");
  }
  return readJson(args.plan);
}

async function runPlan(args) {
  const packageJson = readJson(packageJsonPath(args.package));
  const pins = collectPins(packageJson);
  const registries = await fetchRegistries(pins);
  const plan = buildPlan(packageJson, registries, {
    includePrerelease: includePrereleaseFlag(args),
  });
  if (args.json === true) {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    return;
  }
  process.stdout.write(explain(plan));
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  switch (command) {
    case "self-test":
      selfTest();
      return;
    case "plan":
    case "dry-run":
      await runPlan(args);
      return;
    case "explain":
      process.stdout.write(explain(requirePlan(args)));
      return;
    case "summarize":
      process.stdout.write(githubOutput(requirePlan(args)));
      return;
    case "apply":
      applyPlan(requirePlan(args));
      return;
    case "verify":
      verifyPlan(requirePlan(args));
      return;
    case "write-results":
      writeResults(args);
      return;
    case "sync-issue":
      syncIssue(requirePlan(args));
      return;
    case "sync-pr":
      syncPullRequest(requirePlan(args), readJson(args.results));
      return;
    default:
      throw new Error(
        "usage: node scripts/factory-ai-sdk.mjs <plan|dry-run|self-test|explain|summarize|apply|verify|write-results|sync-issue|sync-pr>"
      );
  }
}

function fakePackument(versions, distTags, directory) {
  const versionMap = {};
  for (const version of versions) {
    versionMap[version] = {
      version,
      repository: {
        type: "git",
        url: "git+https://github.com/vercel/ai.git",
        directory,
      },
    };
  }
  return { versions: versionMap, "dist-tags": distTags };
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function selfTest() {
  let passed = 0;
  const check = (condition, message) => {
    if (!condition) {
      throw new Error(message);
    }
    passed += 1;
  };
  check(semver.gt("7.0.0-beta.187", "7.0.173") === false, "beta is behind");
  const live = readJson(packageJsonPath());
  const livePins = collectPins(live);
  const ai = livePins.find((pin) => pin.name === "ai");
  check(ai?.editable === true, "ai is an exact pin");
  check(ai?.section === "devDependencies", "ai is a devDependency");
  for (const pin of livePins) {
    check(Number.isInteger(pin.major), `${pin.name} has a major`);
    if (pin.editable) {
      check(semver.valid(pin.spec) === pin.spec, `${pin.name} stays exact`);
    }
  }
  const ignored = collectPins({
    dependencies: { yaml: "^2.0.0" },
    devDependencies: { ai: "7.0.173", semver: "7.8.5" },
  });
  check(
    ignored.length === 1 && ignored[0].name === "ai",
    "only ai and @ai-sdk packages are watched"
  );

  const today = buildPlan(
    {
      devDependencies: { ai: "7.0.173" },
      peerDependencies: { "@ai-sdk/provider": "^4.0.0" },
    },
    {
      ai: fakePackument(
        [
          "6.0.340",
          "7.0.173",
          "7.0.186",
          "7.0.0-beta.187",
          "7.0.0-canary.176",
          "5.0.0-alpha.15",
          "0.0.0-snapshot.1",
        ],
        {
          latest: "7.0.186",
          beta: "7.0.0-beta.187",
          canary: "7.0.0-canary.176",
          "ai-v6": "6.0.340",
          alpha: "5.0.0-alpha.15",
          snapshot: "0.0.0-snapshot.1",
        },
        "packages/ai"
      ),
      "@ai-sdk/provider": fakePackument(
        ["4.0.38"],
        { latest: "4.0.38" },
        "packages/provider"
      ),
    },
    { includePrerelease: false, now: "2026-01-01T00:00:00.000Z" }
  );
  // peer-only provider is not an exact dev pin in this fixture.
  check(today.bumps.length === 1, "today fixture bumps ai only");
  check(today.bumps[0].to === "7.0.186", "bump target is 7.0.186");
  check(today.tracking.length === 0, "stale prereleases are not tracked");
  check(
    today.branch === "factory/ai-sdk-7.0.186",
    "branch uses the ai version"
  );
  const beta = today.packages[0].tags.find((tag) => tag.tag === "beta");
  check(
    beta?.reason === "prerelease is not newer than the pin",
    "beta behind the pin is ignored"
  );
  check(
    today.packages[0].changelogUrl ===
      "https://github.com/vercel/ai/blob/HEAD/packages/ai/CHANGELOG.md",
    "changelog link"
  );
  const explained = explain(today);
  check(
    explained.includes("factory/ai-sdk-7.0.186"),
    "explain names the branch"
  );
  check(explained.includes("tracking issue: none"), "explain has no issue");
  check(githubOutput(today).includes("has_bumps=true\n"), "summary bumps");
  check(githubOutput(today).includes("has_tracking=false\n"), "summary issue");

  const movedLatest = buildPlan(
    { devDependencies: { ai: "7.0.173" } },
    {
      ai: fakePackument(
        ["7.0.173", "7.0.186", "7.0.190", "8.0.0"],
        { latest: "8.0.0" },
        "packages/ai"
      ),
    },
    { includePrerelease: false, now: "2026-01-01T00:00:00.000Z" }
  );
  check(movedLatest.bumps[0].to === "7.0.190", "highest in-major stable wins");
  check(movedLatest.tracking.length === 1, "one major notice");
  check(movedLatest.tracking[0].kind === "major", "kind is major");
  check(movedLatest.tracking[0].version === "8.0.0", "tracks 8.0.0");
  check(
    movedLatest.tracking[0].changelogUrl.endsWith("/packages/ai/CHANGELOG.md"),
    "major changelog"
  );
  check(movedLatest.branch === "factory/ai-sdk-7.0.190", "branch stays on v7");
  const issue = renderIssue(movedLatest);
  check(issue.includes(trackingMarker(movedLatest.tracking)), "issue marker");
  check(issue.includes("8.0.0"), "issue names the major");
  check(issue.includes("CHANGELOG.md"), "issue links the changelog");
  const markerItems = [
    {
      kind: "major",
      name: "@ai-sdk/provider",
      version: "5.0.0",
      tags: ["latest"],
    },
    {
      kind: "prerelease",
      name: "ai",
      version: "8.0.0-beta.1",
      tags: ["next"],
    },
  ];
  check(
    trackingMarker(markerItems) === trackingMarker([...markerItems].reverse()),
    "marker is stable"
  );

  const opted = buildPlan(
    { devDependencies: { ai: "7.0.173" } },
    {
      ai: fakePackument(
        ["7.0.173", "7.0.186", "7.1.0-beta.1", "8.0.0-beta.2"],
        { latest: "7.0.186", next: "8.0.0-beta.2", beta: "7.1.0-beta.1" },
        "packages/ai"
      ),
    },
    { includePrerelease: true, now: "2026-01-01T00:00:00.000Z" }
  );
  check(opted.bumps[0].to === "7.1.0-beta.1", "opt-in stays in major 7");
  check(
    opted.tracking.length === 1 && opted.tracking[0].version === "8.0.0-beta.2",
    "opt-in still tracks the next major prerelease"
  );

  const ahead = buildPlan(
    { devDependencies: { ai: "7.0.173" } },
    {
      ai: fakePackument(
        ["7.0.173", "7.0.186", "7.2.0-canary.1"],
        { latest: "7.0.186", canary: "7.2.0-canary.1" },
        "packages/ai"
      ),
    },
    { includePrerelease: false, now: "2026-01-01T00:00:00.000Z" }
  );
  check(ahead.bumps[0].to === "7.0.186", "stable bump stays");
  check(
    ahead.tracking[0]?.version === "7.2.0-canary.1",
    "newer canary is tracked"
  );

  const shadowed = buildPlan(
    { devDependencies: { ai: "7.0.1" } },
    {
      ai: fakePackument(
        ["7.0.1", "7.0.2", "8.0.0", "8.0.0-beta.3"],
        { latest: "8.0.0", beta: "8.0.0-beta.3" },
        "packages/ai"
      ),
    },
    { includePrerelease: false, now: "2026-01-01T00:00:00.000Z" }
  );
  check(shadowed.bumps[0].to === "7.0.2", "in-major bump beside a new major");
  check(
    shadowed.tracking.length === 1 && shadowed.tracking[0].version === "8.0.0",
    "stable major hides its older beta"
  );

  const blocked = buildPlan(
    {
      devDependencies: { "@ai-sdk/provider": "4.0.38" },
      peerDependencies: { "@ai-sdk/provider": "4.0.38" },
    },
    {
      "@ai-sdk/provider": fakePackument(
        ["4.0.38", "4.0.39"],
        { latest: "4.0.39" },
        "packages/provider"
      ),
    },
    { includePrerelease: false, now: "2026-01-01T00:00:00.000Z" }
  );
  check(blocked.bumps.length === 0, "peer range can block a bump");
  check(blocked.branch == null, "no branch without bumps");
  check(
    blocked.packages[0].decision.includes("does not allow"),
    "decision names the peer block"
  );
  check(
    blocked.packages[0].tags.find((tag) => tag.tag === "latest")?.action ===
      "ignore",
    "a blocked target is not labeled as a bump"
  );
  check(
    today.packages[0].tags.find((tag) => tag.tag === "latest")?.action ===
      "bump",
    "the selected dist-tag stays a bump"
  );

  const companion = buildPlan(
    {
      devDependencies: {
        ai: "7.0.186",
        "@ai-sdk/openai": "4.0.118",
      },
    },
    {
      ai: fakePackument(["7.0.186"], { latest: "7.0.186" }, "packages/ai"),
      "@ai-sdk/openai": fakePackument(
        ["4.0.118", "4.0.126"],
        { latest: "4.0.126" },
        "packages/openai"
      ),
    },
    { includePrerelease: false, now: "2026-01-01T00:00:00.000Z" }
  );
  check(
    companion.branch === "factory/ai-sdk-openai-4.0.126",
    "companion branch"
  );

  const several = buildPlan(
    {
      devDependencies: {
        ai: "7.0.186",
        "@ai-sdk/openai": "4.0.118",
        "@ai-sdk/provider": "4.0.38",
      },
    },
    {
      ai: fakePackument(["7.0.186"], { latest: "7.0.186" }, "packages/ai"),
      "@ai-sdk/openai": fakePackument(
        ["4.0.118", "4.0.126"],
        { latest: "4.0.126" },
        "packages/openai"
      ),
      "@ai-sdk/provider": fakePackument(
        ["4.0.38", "4.0.39"],
        { latest: "4.0.39" },
        "packages/provider"
      ),
    },
    { includePrerelease: false, now: "2026-01-01T00:00:00.000Z" }
  );
  check(several.branch === "factory/ai-sdk-7.0.186-deps", "deps branch");
  check(several.bumps.length === 2, "ai is already current");

  const original = {
    devDependencies: { ai: "7.0.1" },
    peerDependencies: { ai: "^7.0.0" },
  };
  const edited = applyBumps(
    original,
    [
      {
        name: "ai",
        section: "devDependencies",
        from: "7.0.1",
        to: "7.0.2",
      },
    ],
    { includePrerelease: false }
  );
  check(original.devDependencies.ai === "7.0.1", "apply does not mutate input");
  check(edited.devDependencies.ai === "7.0.2", "apply writes the pin");
  check(edited.peerDependencies.ai === "^7.0.0", "apply keeps the peer range");
  expectThrow(() =>
    applyBumps(
      original,
      [
        {
          name: "ai",
          section: "devDependencies",
          from: "7.0.1",
          to: "8.0.0",
        },
      ],
      { includePrerelease: false }
    )
  );
  expectThrow(() =>
    applyBumps(
      original,
      [
        {
          name: "ai",
          section: "devDependencies",
          from: "7.0.1",
          to: "7.1.0-beta.1",
        },
      ],
      { includePrerelease: false }
    )
  );

  const rendered = renderPullRequest(
    today,
    {
      install: "success",
      typecheck: "failure",
      lint: "success",
      test: "success",
      build: "skipped",
      logs: { typecheck: "error TS2322\n```secret```" },
    },
    { runUrl: "https://github.com/example/repo/actions/runs/1" }
  );
  check(
    rendered.includes("| typecheck | `pnpm typecheck` | fail |"),
    "fail row"
  );
  check(rendered.includes("error TS2322"), "failure excerpt");
  check(!rendered.includes("```secret```"), "fences cannot break the body");
  check(rendered.includes("Merge it manually"), "merge stays manual");
  check(passed > 30, "self-test covered the policy");
  console.log(`self-test ok (${passed})`);
}

function expectThrow(run) {
  let threw = false;
  try {
    run();
  } catch {
    threw = true;
  }
  assert(threw, "expected a refusal");
}

if (process.argv[1]?.endsWith("factory-ai-sdk.mjs")) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack : error);
    process.exitCode = 1;
  });
}
