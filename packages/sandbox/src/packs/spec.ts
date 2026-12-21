import { canonicalJson, sha256Hex } from "../canonical.ts";

/** Immutable Debian snapshot used for every package-bearing pack. */
export const DEBIAN_SNAPSHOT = {
	baseUrl: "https://snapshot.debian.org/archive/debian/20261218T000000Z",
	suite: "bookworm",
	component: "main",
	architecture: "amd64",
	packagesPath: "dists/bookworm/main/binary-amd64/Packages.xz",
	packagesSha256: "9e0b5aabb2465b3d2e7a7fe27f9913846277833f7a2826e7767acccff5b588c5",
} as const;

export interface BaseImageSpec {
	id: string;
	registry: string;
	repository: string;
	/** Pinned platform manifest digest (linux/amd64). */
	manifestDigest: string;
	platform: { os: "linux"; architecture: "amd64" };
}

export const BASE_IMAGES: Readonly<Record<string, BaseImageSpec>> = {
	"debian-bookworm-slim": {
		id: "debian-bookworm-slim",
		registry: "registry-1.docker.io",
		repository: "library/debian",
		manifestDigest: "sha256:89752e4ca018819124905ecbc6990f385c0e2aab3b7cf7ccb104d7ad3fc5ab5b",
		platform: { os: "linux", architecture: "amd64" },
	},
};

export function baseImageFor(id: string): BaseImageSpec {
	const base = BASE_IMAGES[id];
	if (!base) {
		throw new Error(
			`Unknown sandbox base image ${JSON.stringify(id)}; known: ${Object.keys(BASE_IMAGES).join(", ")}`,
		);
	}
	return base;
}

export interface ArchiveSpec {
	/** Pinned URL; the downloaded bytes must hash to `sha256`. */
	url: string;
	sha256: string;
	/** Absolute guest path where the archive is extracted. */
	dest: string;
	/** Strip leading path components for tar archives. */
	strip?: number;
}

export interface SymlinkSpec {
	/** Absolute guest path of the link. */
	path: string;
	/** Link target, usually relative. */
	target: string;
}

export interface PackFileSpec {
	/** Absolute guest path of the file. */
	path: string;
	content: string;
	mode?: number;
}

/** Bump when layer construction changes so cached packs are rebuilt. */
export const PACK_BUILDER_VERSION = 2;

export interface PackSpecInput {
	name: string;
	description: string;
	debianPackages?: readonly string[];
	archives?: readonly ArchiveSpec[];
	files?: readonly PackFileSpec[];
	symlinks?: readonly SymlinkSpec[];
	executables?: readonly string[];
	env?: Readonly<Record<string, string>>;
}

export interface PackSpec extends PackSpecInput {
	version: 1;
	/** Content hash of the pinned pack declaration. */
	hash: string;
}

function resolvePack(input: PackSpecInput): PackSpec {
	const normalized: PackSpecInput = {
		name: input.name,
		description: input.description,
		...(input.debianPackages?.length ? { debianPackages: [...input.debianPackages].sort() } : {}),
		...(input.archives?.length ? { archives: input.archives } : {}),
		...(input.files?.length ? { files: input.files } : {}),
		...(input.symlinks?.length ? { symlinks: input.symlinks } : {}),
		...(input.executables?.length ? { executables: [...input.executables].sort() } : {}),
		...(input.env ? { env: { ...input.env } } : {}),
	};
	const hash = sha256Hex(
		canonicalJson({ version: 1, builder: PACK_BUILDER_VERSION, debian: DEBIAN_SNAPSHOT, pack: normalized }),
	);
	return { version: 1, ...normalized, hash };
}

const PLAYWRIGHT_VERSION = "1.49.1";
const CHROMIUM_REVISION = 1148;
const FFMPEG_REVISION = 1010;

const PACK_INPUTS: readonly PackSpecInput[] = [
	{
		name: "core",
		description: "Core CLI tools: git, gh, curl, jq, ripgrep, sqlite, ssh, tmux, procps.",
		debianPackages: [
			"ca-certificates",
			"curl",
			"git",
			"git-lfs",
			"jq",
			"less",
			"openssh-client",
			"procps",
			"ripgrep",
			"sqlite3",
			"tmux",
			"wget",
		],
		archives: [
			{
				url: "https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_amd64.tar.gz",
				sha256: "09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e",
				dest: "/usr/local",
				strip: 1,
			},
		],
	},
	{
		name: "node",
		description: "Node 26.15.1 (npm included) and pnpm 12.15.0.",
		debianPackages: ["libatomic1", "libstdc++6"],
		archives: [
			{
				url: "https://nodejs.org/dist/v26.15.1/node-v26.15.1-linux-x64.tar.xz",
				sha256: "382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae",
				dest: "/usr/local",
				strip: 1,
			},
			{
				url: "https://registry.npmjs.org/@pnpm/exe.linux-x64/-/exe.linux-x64-12.15.0.tgz",
				sha256: "402f7045b1e0587acb1542f18d38afbccb6babf3c7451394e6fb3d9f0160c6ca",
				dest: "/usr/local/lib/pnpm",
				strip: 1,
			},
		],
		symlinks: [
			{ path: "/usr/local/bin/pnpm", target: "../lib/pnpm/pnpm" },
			{ path: "/usr/local/bin/pnpx", target: "../lib/pnpm/pnpm" },
			{ path: "/usr/local/bin/pn", target: "../lib/pnpm/pnpm" },
		],
		executables: ["/usr/local/lib/pnpm/pnpm"],
	},
	{
		name: "browser",
		description: `Playwright ${PLAYWRIGHT_VERSION} with Chromium ${CHROMIUM_REVISION}, headless shell, and ffmpeg.`,
		debianPackages: [
			"ffmpeg",
			"fontconfig",
			"fonts-ipafont-gothic",
			"fonts-liberation",
			"fonts-noto-color-emoji",
			"fonts-tlwg-loma-otf",
			"fonts-unifont",
			"fonts-wqy-zenhei",
			"libasound2",
			"libatk-bridge2.0-0",
			"libatk1.0-0",
			"libatspi2.0-0",
			"libcairo2",
			"libcups2",
			"libdbus-1-3",
			"libdrm2",
			"libegl1",
			"libfontconfig1",
			"libfreetype6",
			"libgbm1",
			"libglib2.0-0",
			"libgtk-3-0",
			"libnspr4",
			"libnss3",
			"libpango-1.0-0",
			"libx11-6",
			"libx11-xcb1",
			"libxcb1",
			"libxcomposite1",
			"libxdamage1",
			"libxext6",
			"libxfixes3",
			"libxrandr2",
			"libxshmfence1",
			"xfonts-scalable",
			"xvfb",
		],
		archives: [
			{
				url: `https://playwright.azureedge.net/builds/chromium/${CHROMIUM_REVISION}/chromium-linux.zip`,
				sha256: "7455d17b407bbcd1cc30c5bc8bc81fa4e67ac13635dbd5ca81f7824ec4b50439",
				dest: `/opt/playwright/chromium-${CHROMIUM_REVISION}`,
			},
			{
				url: `https://playwright.azureedge.net/builds/chromium/${CHROMIUM_REVISION}/chromium-headless-shell-linux.zip`,
				sha256: "43c8f1e29e089d9765ed83083ebbcaa7c7fe582aa762d0678f88838b55d92f63",
				dest: `/opt/playwright/chromium_headless_shell-${CHROMIUM_REVISION}`,
			},
			{
				url: `https://playwright.azureedge.net/builds/ffmpeg/${FFMPEG_REVISION}/ffmpeg-linux.zip`,
				sha256: "f1f321f4502480b5531ca3d8db023a522c9f85c59183373699beb8680748299e",
				dest: `/opt/playwright/ffmpeg-${FFMPEG_REVISION}`,
			},
			{
				url: `https://registry.npmjs.org/playwright/-/playwright-${PLAYWRIGHT_VERSION}.tgz`,
				sha256: "75d5bccde062d6a230aa03987a9d5d35e54a873f3032f7a778587441336f209a",
				dest: "/usr/local/lib/node_modules/playwright",
				strip: 1,
			},
			{
				url: `https://registry.npmjs.org/playwright-core/-/playwright-core-${PLAYWRIGHT_VERSION}.tgz`,
				sha256: "fc7544a2dbc24341dfc63c4a67c62ce593bc2e7e3257690f2d12d2f7d2b2d636",
				dest: "/usr/local/lib/node_modules/playwright-core",
				strip: 1,
			},
		],
		symlinks: [{ path: "/usr/local/bin/playwright", target: "../lib/node_modules/playwright/cli.js" }],
		executables: [
			`/opt/playwright/chromium-${CHROMIUM_REVISION}/chrome-linux/chrome`,
			`/opt/playwright/chromium_headless_shell-${CHROMIUM_REVISION}/chrome-linux/headless_shell`,
			`/opt/playwright/ffmpeg-${FFMPEG_REVISION}/ffmpeg-linux`,
			"/usr/local/lib/node_modules/playwright/cli.js",
		],
		env: {
			PLAYWRIGHT_BROWSERS_PATH: "/opt/playwright",
			PLAYWRIGHT_SKIP_BROWSER_GC: "1",
		},
	},
	{
		name: "gdb",
		description: "GNU debugger and gdbserver for in-box debugging.",
		debianPackages: ["gdb", "gdbserver"],
	},
	{
		name: "git-askpass",
		description: "Git askpass helper that reads GITHUB_TOKEN, for token-substituted HTTPS pushes.",
		files: [
			{
				path: "/usr/local/bin/sandbox-git-askpass",
				mode: 0o755,
				content: `#!/bin/sh
case "$1" in
  *Username*) printf '%s\\n' "x-access-token" ;;
  *Password*) printf '%s\\n' "\${GITHUB_TOKEN:-}" ;;
  *) printf '\\n' ;;
esac
`,
			},
		],
	},
	{
		name: "build",
		description: "Native build and database client tooling.",
		debianPackages: [
			"build-essential",
			"ffmpeg",
			"postgresql-client",
			"python3",
			"python3-pip",
			"redis-tools",
			"unzip",
		],
	},
];

const PACKS = new Map<string, PackSpec>(PACK_INPUTS.map((input) => [input.name, resolvePack(input)]));

export function packSpecFor(name: string): PackSpec {
	const spec = PACKS.get(name);
	if (!spec) {
		throw new Error(`Unknown sandbox pack ${JSON.stringify(name)}; known: ${[...PACKS.keys()].sort().join(", ")}`);
	}
	return spec;
}

export function listPackSpecs(): PackSpec[] {
	return [...PACKS.values()];
}
