#!/usr/bin/env node
// tsok release engine (tsok engineering practice, section 8).
//
//   node engine.mjs plan [--channel stable|rc|canary] [--only id,id] [--force id,id]
//   node engine.mjs cut  [--channel …] [--only …] [--force …] [--notes-dir DIR] [--no-commit]
//   node engine.mjs selftest
//
// Input: tools/release/projects.json in the repo (the working directory).
// Model:
//   - independent versions per project; conventional commits that touch the
//     project's paths since its last STABLE tag decide the bump;
//   - a project that depends on a bumped project gets at least a patch;
//   - projects in one `group` share the highest level of the group;
//   - versions come from tags only, never from manifests on the branch;
//   - channels: stable K, rc K-rc.N, canary K-canary.YYYYMMDD.RUN;
//   - the core K never moves backwards: bump(last stable), floored at the
//     newest prerelease core already tagged;
//   - re-running the same workflow run gives the same versions (RUN is the
//     workflow run number, stable across re-runs; N counts existing tags).
// `cut` writes the versions, changelogs and release notes into ONE commit on
// top of HEAD (detached; the branch is not moved) and creates the tags on it.
// Pushing is the caller's job (the release-cut action pushes tags atomically).
// `afterVersion` in projects.json: commands run after the versions are written
// and before the commit (also with --no-commit), for files generated from the
// manifests, e.g. [{"run": "CARGO_BAZEL_REPIN=1 bazel mod deps
// --lockfile_mode=update", "files": ["Cargo.bazel.lock.json",
// "MODULE.bazel.lock"]}]: the crate_universe digest covers Cargo.toml, so a
// version change without a repin fails every Bazel build of the tag.
//
// No dependencies beyond Node >= 20.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/* ── semver ──────────────────────────────────────────────────────────── */

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export function parseVersion(s) {
  const m = SEMVER.exec(s);
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ?? null, raw: s };
}

const coreOf = (v) => `${v.major}.${v.minor}.${v.patch}`;

function cmpCore(a, b) {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

function cmpPre(a, b) {
  // semver 2.0 precedence for the prerelease part
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const x = a.split("."), y = b.split(".");
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === undefined) return -1;
    if (y[i] === undefined) return 1;
    const nx = /^\d+$/.test(x[i]), ny = /^\d+$/.test(y[i]);
    if (nx && ny && +x[i] !== +y[i]) return +x[i] - +y[i];
    if (nx !== ny) return nx ? -1 : 1;
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return 0;
}

export function cmpVersion(a, b) {
  return cmpCore(a, b) || cmpPre(a.pre, b.pre);
}

const LEVELS = ["none", "patch", "minor", "major"];
const maxLevel = (a, b) => (LEVELS.indexOf(a) >= LEVELS.indexOf(b) ? a : b);

export function bump(v, level) {
  // before 1.0.0 a breaking change bumps the minor
  if (level === "major" && v.major === 0) level = "minor";
  if (level === "major") return { major: v.major + 1, minor: 0, patch: 0, pre: null };
  if (level === "minor") return { major: v.major, minor: v.minor + 1, patch: 0, pre: null };
  if (level === "patch") return { major: v.major, minor: v.minor, patch: v.patch + 1, pre: null };
  return { ...v, pre: null };
}

/* ── conventional commits ────────────────────────────────────────────── */

export const DEFAULT_BUMPS = {
  feat: "minor",
  fix: "patch",
  perf: "patch",
  revert: "patch",
};

const CC = /^([a-z]+)(?:\(([^)]*)\))?(!)?: (.+)$/;

export function levelOfCommit(subject, body, bumps = DEFAULT_BUMPS) {
  const m = CC.exec(subject.trim());
  const breaking = /(^|\n)BREAKING[ -]CHANGE: /.test(body ?? "");
  if (!m) return breaking ? "major" : "none";
  if (m[3] || breaking) return "major";
  return bumps[m[1]] ?? "none";
}

export function parseCommit(subject) {
  const m = CC.exec(subject.trim());
  return m ? { type: m[1], scope: m[2] ?? null, breaking: !!m[3], text: m[4] } : null;
}

/* ── tags ────────────────────────────────────────────────────────────── */

export function tagFor(format, id, version) {
  return format.replaceAll("{project}", id).replaceAll("{version}", version);
}

export function tagMatcher(format, id) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const [before, after] = format.replaceAll("{project}", id).split("{version}");
  return new RegExp(`^${esc(before)}(.+)${esc(after ?? "")}$`);
}

function versionsFromTags(tags, formats, id) {
  const out = [];
  for (const f of formats) {
    const re = tagMatcher(f, id);
    for (const t of tags) {
      const m = re.exec(t);
      const v = m && parseVersion(m[1]);
      if (v) out.push({ ...v, tag: t });
    }
  }
  return out.sort(cmpVersion);
}

/* ── version for one project ─────────────────────────────────────────── */

export function nextVersion({ versions, level, channel, run, date }) {
  const stable = versions.filter((v) => v.pre === null);
  const last = stable.at(-1) ?? { major: 0, minor: 0, patch: 0, pre: null, tag: null };
  let k = stable.length ? bump(last, level) : { major: 0, minor: 1, patch: 0, pre: null };
  // floor: never below the newest prerelease core already tagged above `last`
  for (const v of versions) {
    if (v.pre !== null && cmpCore(v, last) > 0 && cmpCore(v, k) > 0) k = { ...v, pre: null };
  }
  const core = coreOf(k);
  if (channel === "stable") return { version: core, base: last };
  if (channel === "rc") {
    const ns = versions
      .filter((v) => coreOf(v) === core && v.pre?.startsWith("rc."))
      .map((v) => +v.pre.split(".")[1])
      .filter(Number.isFinite);
    return { version: `${core}-rc.${(ns.length ? Math.max(...ns) : 0) + 1}`, base: last };
  }
  if (channel === "canary") {
    if (!run) throw new Error("canary needs a run number (GITHUB_RUN_NUMBER)");
    return { version: `${core}-canary.${date}.${run}`, base: last };
  }
  throw new Error(`unknown channel ${channel}`);
}

/* ── repo access ─────────────────────────────────────────────────────── */

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 << 20 }).trimEnd();
}

function loadProjects(root) {
  const file = path.join(root, "tools/release/projects.json");
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(cfg.projects) || cfg.projects.length === 0) throw new Error(`${file}: no projects`);
  const tagFormat = cfg.tagFormat ?? (cfg.projects.length === 1 ? "v{version}" : "{project}@v{version}");
  const ids = new Set();
  for (const p of cfg.projects) {
    if (!p.id || !p.path) throw new Error(`${file}: every project needs id and path`);
    if (ids.has(p.id)) throw new Error(`${file}: duplicate project ${p.id}`);
    ids.add(p.id);
  }
  for (const p of cfg.projects) {
    for (const d of p.dependsOn ?? []) if (!ids.has(d)) throw new Error(`${p.id}: unknown dependsOn ${d}`);
  }
  for (const a of cfg.afterVersion ?? []) {
    if (typeof a.run !== "string" || !Array.isArray(a.files) || a.files.length === 0) {
      throw new Error(`${file}: every afterVersion entry needs run (string) and files (non-empty list)`);
    }
  }
  if (cfg.projects.length > 1 && !tagFormat.includes("{project}")) {
    throw new Error(`${file}: tagFormat must contain {project} when there is more than one project`);
  }
  return { ...cfg, tagFormat, bumps: { ...DEFAULT_BUMPS, ...(cfg.bumps ?? {}) } };
}

function commitsSince(tag, paths) {
  const range = tag ? `${tag}..HEAD` : "HEAD";
  const out = git("log", "--no-merges", "--format=%H%x1f%s%x1f%b%x1f%an%x1e", range, "--", ...paths);
  return out
    .split("\x1e")
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => {
      const [sha, subject, body, author] = r.split("\x1f");
      return { sha, subject, body, author };
    });
}

/* ── plan ────────────────────────────────────────────────────────────── */

export function plan({ cfg, tags, commitsFor, channel, run, date, only, force }) {
  const formats = (p) => [cfg.tagFormat, ...(p.legacyTagFormats ?? [])];
  const state = new Map();
  for (const p of cfg.projects) {
    const versions = versionsFromTags(tags, formats(p), p.id);
    const lastStable = versions.filter((v) => v.pre === null).at(-1) ?? null;
    const commits = commitsFor(lastStable?.tag ?? null, [p.path, ...(p.extraPaths ?? [])]);
    let level = "none";
    for (const c of commits) level = maxLevel(level, levelOfCommit(c.subject, c.body, cfg.bumps));
    if (force?.includes(p.id) && level === "none") level = "patch";
    state.set(p.id, { p, versions, lastStable, commits, level, reasons: level === "none" ? [] : ["commits"] });
  }
  // dependents of a released project get at least a patch (to a fixed point)
  for (let changed = true; changed; ) {
    changed = false;
    for (const s of state.values()) {
      for (const d of s.p.dependsOn ?? []) {
        if (state.get(d).level !== "none" && s.level === "none") {
          s.level = "patch";
          s.reasons.push(`dependency ${d}`);
          changed = true;
        }
      }
    }
    // a group shares its highest level
    const groups = new Map();
    for (const s of state.values()) {
      if (!s.p.group) continue;
      groups.set(s.p.group, maxLevel(groups.get(s.p.group) ?? "none", s.level));
    }
    for (const s of state.values()) {
      const g = s.p.group && groups.get(s.p.group);
      if (g && g !== s.level && LEVELS.indexOf(g) > LEVELS.indexOf(s.level)) {
        s.level = g;
        s.reasons.push(`group ${s.p.group}`);
        changed = true;
      }
    }
  }
  const out = [];
  for (const s of state.values()) {
    if (s.level === "none") continue;
    if (only?.length && !only.includes(s.p.id)) continue;
    if (s.p.channels && !s.p.channels.includes(channel)) continue;
    const { version } = nextVersion({ versions: s.versions, level: s.level, channel, run, date });
    const tag = tagFor(cfg.tagFormat, s.p.id, version);
    if (tags.includes(tag)) throw new Error(`tag ${tag} already exists; nothing new to release for ${s.p.id}`);
    out.push({
      id: s.p.id,
      path: s.p.path,
      from: s.lastStable?.raw ?? null,
      fromTag: s.lastStable?.tag ?? null,
      version,
      tag,
      level: s.level,
      reasons: s.reasons,
      commits: s.commits.map((c) => ({ sha: c.sha, subject: c.subject, author: c.author })),
    });
  }
  return out;
}

/* ── manifests ───────────────────────────────────────────────────────── */

function setTomlVersion(text, section, version) {
  // set `version = "…"` inside [section] (first occurrence); returns null if absent
  const lines = text.split("\n");
  let inSec = false;
  for (let i = 0; i < lines.length; i++) {
    const h = /^\s*\[([^\]]+)\]\s*$/.exec(lines[i]);
    if (h) inSec = h[1].trim() === section;
    else if (inSec && /^\s*version\s*=/.test(lines[i])) {
      lines[i] = lines[i].replace(/=\s*"[^"]*"/, `= "${version}"`);
      return lines.join("\n");
    }
  }
  return null;
}

export function setJsonVersion(text, version, file = "package.json") {
  // Change only the top-level "version" value; keep every other byte (key
  // order, escapes, indentation). A small scanner tracks string and nesting
  // state, so a nested "version" key is never touched.
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") depth--;
    else if (ch === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const key = text.slice(i + 1, j);
      let k = j + 1;
      while (/\s/.test(text[k])) k++;
      if (depth === 1 && key === "version" && text[k] === ":") {
        k++;
        while (/\s/.test(text[k])) k++;
        if (text[k] !== '"') throw new Error(`${file}: top-level "version" is not a string`);
        let end = k + 1;
        while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
        const out = text.slice(0, k + 1) + version + text.slice(end);
        if (JSON.parse(out).version !== version) throw new Error(`${file}: version edit failed`);
        return out;
      }
      i = j;
    }
  }
  throw new Error(`${file}: no top-level "version" field`);
}

export function writeManifests(root, rel, versions /* Map id -> {version, names:Set} */) {
  const changed = [];
  const dir = path.join(root, rel.path);
  const v = rel.version;
  const cargo = path.join(dir, "Cargo.toml");
  if (fs.existsSync(cargo)) {
    let t = fs.readFileSync(cargo, "utf8");
    const n = setTomlVersion(t, "package", v) ?? setTomlVersion(t, "workspace.package", v);
    if (n === null) throw new Error(`${cargo}: no version in [package] or [workspace.package]`);
    fs.writeFileSync(cargo, n);
    changed.push(cargo);
  }
  const pj = path.join(dir, "package.json");
  if (fs.existsSync(pj)) {
    fs.writeFileSync(pj, setJsonVersion(fs.readFileSync(pj, "utf8"), v, pj));
    changed.push(pj);
  }
  const py = path.join(dir, "pyproject.toml");
  if (fs.existsSync(py)) {
    const n = setTomlVersion(fs.readFileSync(py, "utf8"), "project", v);
    if (n !== null) {
      fs.writeFileSync(py, n);
      changed.push(py);
    }
  }
  const chart = path.join(dir, "Chart.yaml");
  if (fs.existsSync(chart)) {
    const t = fs.readFileSync(chart, "utf8")
      .replace(/^version:.*$/m, `version: ${v}`)
      .replace(/^appVersion:.*$/m, `appVersion: "${v}"`);
    fs.writeFileSync(chart, t);
    changed.push(chart);
  }
  for (const extra of rel.versionFiles ?? []) {
    // { file, pattern } where pattern has one capture group for the version
    const f = path.join(root, extra.file);
    const re = new RegExp(extra.pattern, "m");
    const t = fs.readFileSync(f, "utf8");
    if (!re.test(t)) throw new Error(`${extra.file}: pattern ${extra.pattern} not found`);
    fs.writeFileSync(f, t.replace(re, (m, g) => m.replace(g, v)));
    changed.push(f);
  }
  return changed;
}

export function updateCargoLock(root, released /* [{crate, version}] */) {
  const lock = path.join(root, "Cargo.lock");
  if (!fs.existsSync(lock) || released.length === 0) return [];
  let t = fs.readFileSync(lock, "utf8");
  for (const { crate, version } of released) {
    // workspace members have no `source` line; only rewrite those entries
    const re = new RegExp(`(\\[\\[package\\]\\]\\nname = "${crate.replace(/[-]/g, "\\-")}"\\nversion = ")[^"]*("\\n)(?!source)`, "g");
    t = t.replace(re, `$1${version}$2`);
  }
  fs.writeFileSync(lock, t);
  return [lock];
}

/* ── notes and changelog ─────────────────────────────────────────────── */

const SECTIONS = [
  ["breaking", "Breaking changes"],
  ["feat", "Features"],
  ["fix", "Fixes"],
  ["perf", "Performance"],
  ["revert", "Reverts"],
  ["other", "Other changes"],
];

export function renderNotes(rel, date) {
  const buckets = Object.fromEntries(SECTIONS.map(([k]) => [k, []]));
  for (const c of rel.commits) {
    const p = parseCommit(c.subject);
    const line = `- ${p ? (p.scope ? `**${p.scope}:** ` : "") + p.text : c.subject} (${c.sha.slice(0, 7)})`;
    if (p?.breaking) buckets.breaking.push(line);
    else if (p && buckets[p.type]) buckets[p.type].push(line);
    else if (p && ["docs", "chore", "ci", "test", "build", "style", "refactor"].includes(p.type)) continue;
    else buckets.other.push(line);
  }
  let md = `## ${rel.version} (${date})\n\n`;
  for (const [k, title] of SECTIONS) {
    if (buckets[k].length) md += `### ${title}\n\n${buckets[k].join("\n")}\n\n`;
  }
  if (rel.reasons.some((r) => r !== "commits")) md += `Released because of: ${rel.reasons.join(", ")}.\n\n`;
  return md;
}

function prependChangelog(file, md) {
  const head = "# Changelog\n\n";
  const old = fs.existsSync(file) ? fs.readFileSync(file, "utf8").replace(/^# Changelog\s*\n+/, "") : "";
  fs.writeFileSync(file, head + md + old);
}

/* ── CLI ─────────────────────────────────────────────────────────────── */

function arg(argv, name, dflt = null) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
}

function list(s) {
  return s ? s.split(/[,\s]+/).filter(Boolean) : null;
}

function utcDate() {
  return new Date().toISOString().slice(0, 10).replaceAll("-", "");
}

function main(argv) {
  const cmd = argv[0];
  if (cmd === "selftest") return selftest();
  if (cmd !== "plan" && cmd !== "cut") {
    console.error("usage: engine.mjs plan|cut|selftest [--channel stable|rc|canary] [--only ids] [--force ids]");
    process.exit(2);
  }
  const root = git("rev-parse", "--show-toplevel");
  process.chdir(root);
  const cfg = loadProjects(root);
  const channel = arg(argv, "--channel", "stable");
  const run = process.env.GITHUB_RUN_NUMBER ?? arg(argv, "--run");
  const tags = git("tag", "--list").split("\n").filter(Boolean);
  const releases = plan({
    cfg,
    tags,
    commitsFor: commitsSince,
    channel,
    run,
    date: utcDate(),
    only: list(arg(argv, "--only")),
    force: list(arg(argv, "--force")),
  });
  const summary = { channel, released: releases.length > 0, releases };
  if (cmd === "plan") {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  if (!releases.length) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  const date = new Date().toISOString().slice(0, 10);
  const notesDir = arg(argv, "--notes-dir", path.join(os.tmpdir(), "release-notes"));
  fs.mkdirSync(notesDir, { recursive: true });
  const changed = [];
  const crates = [];
  for (const r of releases) {
    const p = cfg.projects.find((x) => x.id === r.id);
    changed.push(...writeManifests(root, { ...p, version: r.version }));
    const cargo = path.join(root, p.path, "Cargo.toml");
    if (fs.existsSync(cargo)) {
      const name = /^\s*name\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(cargo, "utf8"));
      if (name) crates.push({ crate: name[1], version: r.version });
    }
    const md = renderNotes(r, date);
    fs.writeFileSync(path.join(notesDir, `${r.id}.md`), md);
    if (channel === "stable") {
      const cl = path.join(root, p.path, "CHANGELOG.md");
      prependChangelog(cl, md);
      changed.push(cl);
    }
  }
  changed.push(...updateCargoLock(root, crates));
  for (const a of cfg.afterVersion ?? []) {
    // stdout goes to stderr: this command's stdout is the JSON result.
    execFileSync("bash", ["-euo", "pipefail", "-c", a.run], { cwd: root, stdio: ["ignore", 2, 2] });
    for (const f of a.files) {
      const abs = path.join(root, f);
      if (!fs.existsSync(abs)) throw new Error(`afterVersion: ${f} does not exist after: ${a.run}`);
      changed.push(abs);
    }
  }
  if (argv.includes("--no-commit")) {
    console.log(JSON.stringify({ ...summary, changed }, null, 2));
    return;
  }
  git("add", "--", ...new Set(changed.map((f) => path.relative(root, f))));
  const msg = `chore(release): ${releases.map((r) => r.tag).join(" ")}`;
  git("commit", "--no-verify", "-q", "-m", msg);
  const sha = git("rev-parse", "HEAD");
  for (const r of releases) git("tag", "-a", r.tag, "-m", r.tag, sha);
  console.log(JSON.stringify({ ...summary, ref: sha, tags: releases.map((r) => r.tag), notesDir }, null, 2));
}

/* ── selftest ────────────────────────────────────────────────────────── */

function selftest() {
  const eq = (a, b, what) => {
    const sa = JSON.stringify(a), sb = JSON.stringify(b);
    if (sa !== sb) throw new Error(`selftest ${what}: got ${sa}, want ${sb}`);
  };
  eq(levelOfCommit("feat(cli): x", ""), "minor", "feat");
  eq(levelOfCommit("fix: x", ""), "patch", "fix");
  eq(levelOfCommit("feat!: x", ""), "major", "bang");
  eq(levelOfCommit("chore: x", "BREAKING CHANGE: y"), "major", "footer");
  eq(levelOfCommit("docs: x", ""), "none", "docs");
  eq(levelOfCommit("refactor: x", "", { ...DEFAULT_BUMPS, refactor: "patch" }), "patch", "custom bump");
  eq(levelOfCommit("Update readme", ""), "none", "not conventional");

  const V = (s, tag) => ({ ...parseVersion(s), tag: tag ?? `v${s}` });
  const base = { run: "7", date: "20261214" };
  eq(nextVersion({ ...base, versions: [V("0.2.7")], level: "minor", channel: "stable" }).version, "0.3.0", "minor");
  eq(nextVersion({ ...base, versions: [V("0.2.7")], level: "major", channel: "stable" }).version, "0.3.0", "pre-1.0 major");
  eq(nextVersion({ ...base, versions: [V("1.2.3")], level: "major", channel: "stable" }).version, "2.0.0", "major");
  eq(nextVersion({ ...base, versions: [], level: "patch", channel: "stable" }).version, "0.1.0", "first");
  eq(nextVersion({ ...base, versions: [V("1.0.0"), V("1.1.0-rc.1"), V("1.1.0-rc.2")], level: "minor", channel: "rc" }).version,
    "1.1.0-rc.3", "rc next");
  eq(nextVersion({ ...base, versions: [V("1.0.0"), V("1.1.0-rc.2")], level: "patch", channel: "stable" }).version,
    "1.1.0", "floor at prerelease core");
  eq(nextVersion({ ...base, versions: [V("1.0.0")], level: "patch", channel: "canary" }).version,
    "1.0.1-canary.20261214.7", "canary");
  eq(cmpVersion(parseVersion("1.0.0-rc.10"), parseVersion("1.0.0-rc.9")) > 0, true, "numeric prerelease order");
  eq(cmpVersion(parseVersion("1.0.0"), parseVersion("1.0.0-rc.9")) > 0, true, "release after rc");

  eq(tagFor("{project}@v{version}", "cli", "1.2.0"), "cli@v1.2.0", "tag format");
  eq(tagMatcher("{project}@v{version}", "cli").exec("cli@v1.2.0")[1], "1.2.0", "tag match");
  eq(tagMatcher("{project}@v{version}", "cli").exec("cli-x@v1.2.0"), null, "tag no cross-match");

  // plan: dependency patch, group sharing, legacy tags
  const cfg = {
    tagFormat: "{project}@v{version}",
    bumps: DEFAULT_BUMPS,
    projects: [
      { id: "core", path: "libs/core" },
      { id: "cli", path: "apps/cli", dependsOn: ["core"] },
      { id: "a", path: "libs/a", group: "g" },
      { id: "b", path: "libs/b", group: "g" },
      { id: "old", path: "apps/old", legacyTagFormats: ["old-v{version}"] },
    ],
  };
  const commits = {
    "libs/core": [{ sha: "a".repeat(40), subject: "feat(core): new api", body: "", author: "x" }],
    "libs/a": [{ sha: "b".repeat(40), subject: "fix: bug", body: "", author: "x" }],
    "libs/b": [{ sha: "c".repeat(40), subject: "feat: thing", body: "", author: "x" }],
    "apps/old": [{ sha: "d".repeat(40), subject: "fix: y", body: "", author: "x" }],
  };
  const tags = ["core@v1.0.0", "cli@v2.0.0", "a@v0.1.0", "b@v0.1.0", "old-v3.4.5"];
  const r = plan({ cfg, tags, commitsFor: (_t, paths) => commits[paths[0]] ?? [], channel: "stable", ...base });
  const got = Object.fromEntries(r.map((x) => [x.id, x.version]));
  eq(got, { core: "1.1.0", cli: "2.0.1", a: "0.2.0", b: "0.2.0", old: "3.4.6" }, "plan");
  eq(r.find((x) => x.id === "old").tag, "old@v3.4.6", "legacy tags read, new format written");

  // manifests
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "engine-selftest-"));
  try {
    fs.mkdirSync(path.join(tmp, "apps/cli"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "apps/cli/Cargo.toml"),
      '[package]\nname = "x-cli"\nversion = "0.0.0"\n\n[dependencies]\nserde = { version = "1" }\n');
    fs.writeFileSync(path.join(tmp, "apps/cli/package.json"), '{"name":"@x/cli","version":"0.0.0"}\n');
    fs.writeFileSync(path.join(tmp, "Cargo.lock"),
      '[[package]]\nname = "serde"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n\n' +
      '[[package]]\nname = "x-cli"\nversion = "0.0.0"\ndependencies = [\n "serde",\n]\n');
    writeManifests(tmp, { path: "apps/cli", version: "2.0.1" });
    updateCargoLock(tmp, [{ crate: "x-cli", version: "2.0.1" }, { crate: "serde", version: "9.9.9" }]);
    const cargo = fs.readFileSync(path.join(tmp, "apps/cli/Cargo.toml"), "utf8");
    eq(/^version = "2.0.1"$/m.test(cargo) && /serde = \{ version = "1" \}/.test(cargo), true, "Cargo.toml");
    eq(JSON.parse(fs.readFileSync(path.join(tmp, "apps/cli/package.json"))).version, "2.0.1", "package.json");
    const lock = fs.readFileSync(path.join(tmp, "Cargo.lock"), "utf8");
    eq(lock.includes('name = "x-cli"\nversion = "2.0.1"') && lock.includes('name = "serde"\nversion = "1.0.0"'),
      true, "Cargo.lock: workspace crate only");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  eq(setTomlVersion('[tool.x]\nversion = "9"\n\n[project]\nname = "a"\nversion = "0.0.0"\n', "project", "1.2.3"),
    '[tool.x]\nversion = "9"\n\n[project]\nname = "a"\nversion = "1.2.3"\n', "toml: only the named section");
  eq(setTomlVersion('[package]\nname = "a"\n', "package", "1.0.0"), null, "toml: no version line");
  eq(setJsonVersion('{\n  "name": "a",\n  "d": "x \\u2014 y",\n  "deps": {\n    "version": "1"\n  },\n  "version": "0.0.0"\n}\n', "1.2.3"),
    '{\n  "name": "a",\n  "d": "x \\u2014 y",\n  "deps": {\n    "version": "1"\n  },\n  "version": "1.2.3"\n}\n', "json: top level only, bytes kept");

  const notes = renderNotes({ version: "1.1.0", reasons: ["commits"], commits: [
    { sha: "a".repeat(40), subject: "feat(cli): add --json" },
    { sha: "b".repeat(40), subject: "fix!: drop flag" },
    { sha: "c".repeat(40), subject: "chore: tidy" },
  ] }, "2026-12-14");
  eq(notes.includes("### Breaking changes") && notes.includes("**cli:** add --json") && !notes.includes("tidy"),
    true, "notes");
  console.log("selftest: ok");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`release engine: ${e.message}`);
    process.exit(1);
  }
}
