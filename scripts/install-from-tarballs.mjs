#!/usr/bin/env node
/**
 * Offline / CDN dependency downloader & installer for Daas.
 *
 * Reads package-lock.json, optionally batch-downloads tarballs via curl.exe from
 * npmmirror CDN (no npm registry needed), verifies SHA-512 integrity, extracts each
 * package into its exact lockfile path using system `tar`, and creates workspace links.
 *
 * Never calls npm, never contacts any npm registry, and never runs lifecycle scripts.
 *
 * Usage:
 *   node scripts/install-from-tarballs.mjs [options]
 *     --download              Download missing/invalid .tgz files via curl from CDN first
 *     --only-download         Download tarballs only (do not extract into node_modules)
 *     --print-commands        Print raw curl.exe download commands and exit
 *     --cdn <url>             CDN base URL (default: https://cdn.npmmirror.com/packages)
 *     --tarballs <dir>        Tarball directory (default: .offline-tarballs)
 *     --include-dev           Include devDependencies (default: runtime dependencies only)
 *     --clean                 Remove existing node_modules before extracting
 *     --concurrency <n>       Parallel curl downloads (default: 4)
 */

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const args = process.argv.slice(2);
let tarballDir = ".offline-tarballs";
let cdnBase = "https://cdn.npmmirror.com/packages";
let includeDev = false;
let cleanFirst = false;
let shouldDownload = false;
let onlyDownload = false;
let printCommands = false;
let concurrency = 4;

for (let i = 0; i < args.length; i++) {
	const arg = args[i];
	if (arg === "--tarballs" && args[i + 1]) {
		tarballDir = args[++i];
	} else if (arg === "--cdn" && args[i + 1]) {
		cdnBase = args[++i];
	} else if (arg === "--concurrency" && args[i + 1]) {
		concurrency = Math.max(1, Number.parseInt(args[++i], 10) || 4);
	} else if (arg === "--include-dev") {
		includeDev = true;
	} else if (arg === "--clean") {
		cleanFirst = true;
	} else if (arg === "--download") {
		shouldDownload = true;
	} else if (arg === "--only-download") {
		shouldDownload = true;
		onlyDownload = true;
	} else if (arg === "--print-commands") {
		printCommands = true;
	} else if (arg === "-h" || arg === "--help") {
		console.log(
			"Usage: node scripts/install-from-tarballs.mjs [--download] [--only-download] [--print-commands] [--cdn <url>] [--tarballs <dir>] [--include-dev] [--clean] [--concurrency <n>]",
		);
		process.exit(0);
	} else {
		console.error(`Unknown argument: ${arg}`);
		process.exit(1);
	}
}

const repoRoot = resolve(".");
const primaryLockPath = join(repoRoot, "package-lock.json");
const fallbackLockPath = join(repoRoot, "daas-lock.json");
const lockPath = existsSync(primaryLockPath) ? primaryLockPath : fallbackLockPath;
const tarballsRoot = resolve(repoRoot, tarballDir);
const cdnTrimmed = cdnBase.replace(/\/+$/, "");

if (!existsSync(lockPath)) {
	console.error(`Lockfile not found (checked ${primaryLockPath} and ${fallbackLockPath})`);
	process.exit(1);
}

const lock = JSON.parse(readFileSync(lockPath, "utf8"));
const packages = lock.packages ?? {};

function matchesPlatform(entry) {
	if (Array.isArray(entry.os) && entry.os.length > 0) {
		const allowed = entry.os.some((v) => v === process.platform);
		const negated = entry.os.some((v) => v === `!${process.platform}`);
		const hasPositive = entry.os.some((v) => !v.startsWith("!"));
		if (negated || (hasPositive && !allowed)) return false;
	}
	if (Array.isArray(entry.cpu) && entry.cpu.length > 0) {
		const allowed = entry.cpu.some((v) => v === process.arch);
		const negated = entry.cpu.some((v) => v === `!${process.arch}`);
		const hasPositive = entry.cpu.some((v) => !v.startsWith("!"));
		if (negated || (hasPositive && !allowed)) return false;
	}
	return true;
}

function packageNameFromLoc(loc) {
	const marker = "node_modules/";
	const idx = loc.lastIndexOf(marker);
	return idx >= 0 ? loc.slice(idx + marker.length) : "";
}

function tarballFileName(name, version) {
	return `${name.replace(/^@/, "").replace(/\//g, "__")}-${version}.tgz`;
}

function tarballUrl(name, version) {
	const shortName = name.includes("/") ? name.split("/")[1] : name;
	return `${cdnTrimmed}/${name}/${version}/${shortName}-${version}.tgz`;
}

function checkIntegrity(filePath, integrity) {
	if (!existsSync(filePath)) return false;
	if (!integrity) return true;
	const dash = integrity.indexOf("-");
	if (dash <= 0) return true;
	const algo = integrity.slice(0, dash);
	const expected = integrity.slice(dash + 1);
	const actual = createHash(algo).update(readFileSync(filePath)).digest("base64");
	return actual === expected;
}

const toInstall = [];
const workspaceLinks = [];

for (const [loc, entry] of Object.entries(packages)) {
	if (!loc.includes("node_modules/")) continue;
	if (entry.link) {
		if (entry.resolved) workspaceLinks.push({ loc, target: entry.resolved });
		continue;
	}
	if (!includeDev && entry.dev) continue;
	if (!matchesPlatform(entry)) continue;
	const name = packageNameFromLoc(loc);
	if (!name || !entry.version) continue;
	const fileName = tarballFileName(name, entry.version);
	toInstall.push({
		loc,
		name,
		version: entry.version,
		integrity: entry.integrity,
		fileName,
		url: tarballUrl(name, entry.version),
		file: join(tarballsRoot, fileName),
	});
}

const uniqueTarballs = [...new Map(toInstall.map((item) => [item.fileName, item])).values()].sort((a, b) =>
	a.name.localeCompare(b.name),
);

if (printCommands) {
	const curlCmd = process.platform === "win32" ? "curl.exe" : "curl";
	for (const item of uniqueTarballs) {
		console.log(`${curlCmd} -fsSL -o "${tarballDir}/${item.fileName}" "${item.url}"`);
	}
	process.exit(0);
}

if (shouldDownload) {
	mkdirSync(tarballsRoot, { recursive: true });
	const curlCmd = process.platform === "win32" ? "curl.exe" : "curl";
	const total = uniqueTarballs.length;
	let cursor = 0;
	let downloaded = 0;
	let skipped = 0;
	console.log(`Preparing ${total} package tarball(s) from ${cdnTrimmed} -> ${tarballsRoot}`);

	async function worker() {
		while (cursor < total) {
			const idx = cursor++;
			const item = uniqueTarballs[idx];
			if (checkIntegrity(item.file, item.integrity)) {
				skipped++;
				continue;
			}
			console.log(`[${idx + 1}/${total}] Downloading ${item.name}@${item.version}`);
			const tmpFile = `${item.file}.part`;
			try {
				await execFileAsync(curlCmd, ["-fsSL", "--retry", "3", "--retry-delay", "1", "-o", tmpFile, item.url]);
			} catch (err) {
				rmSync(tmpFile, { force: true });
				throw new Error(`Failed to download ${item.url}: ${err instanceof Error ? err.message : String(err)}`);
			}
			if (!checkIntegrity(tmpFile, item.integrity)) {
				rmSync(tmpFile, { force: true });
				throw new Error(`SHA integrity check failed for ${item.name}@${item.version} from ${item.url}`);
			}
			renameSync(tmpFile, item.file);
			downloaded++;
		}
	}

	await Promise.all(Array.from({ length: Math.min(concurrency, total) }, () => worker()));
	console.log(`Done: downloaded ${downloaded}, cached ${skipped}, total ${total} tarballs.`);
	if (onlyDownload) process.exit(0);
}

if (!existsSync(tarballsRoot)) {
	console.error(`Tarball directory not found: ${tarballsRoot}`);
	console.error("Run .\\scripts\\download-cdn-deps.ps1 first to download tarballs.");
	process.exit(1);
}

const missing = [];
for (const item of toInstall) {
	if (!existsSync(item.file)) {
		missing.push(`${item.name}@${item.version} (${item.file})`);
	} else if (!checkIntegrity(item.file, item.integrity)) {
		throw new Error(`Integrity mismatch for ${item.file} (expected ${item.integrity})`);
	}
}

if (missing.length > 0) {
	console.error(`Missing ${missing.length} tarball(s) in ${tarballsRoot}:`);
	for (const m of missing) console.error(`  - ${m}`);
	process.exit(1);
}

if (cleanFirst) {
	rmSync(join(repoRoot, "node_modules"), { recursive: true, force: true });
	for (const ws of lock.packages[""]?.workspaces ?? []) {
		rmSync(join(repoRoot, ws, "node_modules"), { recursive: true, force: true });
	}
}

// Install shallower paths before nested node_modules paths.
toInstall.sort((a, b) => a.loc.length - b.loc.length);

const tarCmd = process.platform === "win32" ? "tar.exe" : "tar";
let count = 0;
for (const item of toInstall) {
	count++;
	const destDir = join(repoRoot, item.loc);
	rmSync(destDir, { recursive: true, force: true });
	mkdirSync(destDir, { recursive: true });
	execFileSync(tarCmd, ["-xzf", item.file, "--strip-components=1", "-C", destDir], {
		stdio: ["ignore", "ignore", "pipe"],
	});
}

for (const link of workspaceLinks) {
	const linkPath = join(repoRoot, link.loc);
	const targetPath = resolve(repoRoot, link.target);
	if (!existsSync(targetPath)) continue;
	mkdirSync(dirname(linkPath), { recursive: true });
	rmSync(linkPath, { recursive: true, force: true });
	symlinkSync(targetPath, linkPath, process.platform === "win32" ? "junction" : "dir");
}

console.log(
	`Installed ${count} packages (${includeDev ? "runtime + dev" : "runtime only"}) and ${workspaceLinks.length} workspace links from ${tarballsRoot}.`,
);
