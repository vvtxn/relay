import { Effect } from "effect";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { ARTIFACTS_DIR, type AttachmentRef } from "@vvtxn/relay/core/artifacts.ts";
import { attempt } from "@vvtxn/relay/core/effect.ts";
import type { Tool, ToolResult } from "@vvtxn/relay/core/tools/types.ts";
import type { SandboxProvider } from "./sandbox.ts";

const SCRIPT_PATH = "/tmp/relay-browser-check.cjs";
const MAX_BODY = 5_000;

/**
 * Runs a one-shot Playwright check inside the current managed box.
 *
 * The generated session tool script lives in the guest `/tmp`; agents should
 * never add probe `.mjs` files to the repository. The script prefers the
 * project's Playwright install and falls back to the globally installed one
 * from the prepared image. Screenshots (and optionally a recording) are written
 * to `<workspace>/.relay/artifacts`, which is bind-mounted back to the host so
 * the server can serve them as chat artifacts.
 */
const BROWSER_CHECK_SCRIPT = String.raw`
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

function loadPlaywright() {
  const candidates = [
    path.join(process.cwd(), "node_modules", "playwright"),
    "/usr/local/lib/node_modules/playwright",
    "playwright",
  ];
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {
      // Try the next location.
    }
  }
  throw new Error("Playwright is not installed in this box");
}

function finalizeVideo(videoDir, artifactsDir, stamp) {
  const files = fs.existsSync(videoDir)
    ? fs.readdirSync(videoDir).filter((file) => file.endsWith(".webm"))
    : [];
  const source = files[0] ? path.join(videoDir, files[0]) : null;
  if (!source) return null;
  const mp4Path = path.join(artifactsDir, "browser-" + stamp + ".mp4");
  try {
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", source, "-pix_fmt", "yuv420p", mp4Path], {
      stdio: "ignore",
    });
    let thumbnail;
    const posterPath = path.join(artifactsDir, "browser-" + stamp + "-poster.png");
    try {
      execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", mp4Path, "-frames:v", "1", posterPath], {
        stdio: "ignore",
      });
      if (fs.existsSync(posterPath)) {
        thumbnail = {
          name: path.basename(posterPath),
          path: path.relative(process.cwd(), posterPath),
          mime: "image/png",
        };
      }
    } catch {
      // A poster frame is optional.
    }
    return {
      name: "browser-" + stamp + ".mp4",
      path: path.relative(process.cwd(), mp4Path),
      mime: "video/mp4",
      ...(thumbnail ? { thumbnail } : {}),
    };
  } catch {
    const webmPath = path.join(artifactsDir, "browser-" + stamp + ".webm");
    fs.copyFileSync(source, webmPath);
    return {
      name: "browser-" + stamp + ".webm",
      path: path.relative(process.cwd(), webmPath),
      mime: "video/webm",
    };
  }
}

(async () => {
  const config = JSON.parse(Buffer.from(process.env.RELAY_BROWSER_CONFIG, "base64").toString("utf8"));
  const { chromium } = loadPlaywright();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const artifactsDir = path.join(process.cwd(), ".relay", "artifacts");
  fs.mkdirSync(artifactsDir, { recursive: true });
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  let videoDir = null;
  const contextOptions = { viewport: { width: 1280, height: 800 } };
  if (config.video) {
    videoDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-video-"));
    contextOptions.recordVideo = { dir: videoDir, size: { width: 1280, height: 800 } };
  }
  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push("pageerror: " + error.message));
  let result = null;
  try {
    const response = await page.goto(config.url, {
      waitUntil: "domcontentloaded",
      timeout: config.timeoutMs,
    });
    if (config.waitFor) await page.waitForSelector(config.waitFor, { timeout: config.timeoutMs });
    if (config.waitMs) await page.waitForTimeout(config.waitMs);
    let evaluated;
    if (config.evaluate) {
      evaluated = await page.evaluate((source) => eval(source), config.evaluate);
    }
    let scriptResult;
    if (config.script) {
      scriptResult = await page.evaluate(
        async (source) => await eval("(async () => {" + source + "})()"),
        config.script,
      );
    }
    const artifacts = [];
    if (config.screenshot) {
      const shotPath = path.join(artifactsDir, "browser-" + stamp + ".png");
      await page.screenshot({ path: shotPath, fullPage: true });
      artifacts.push({
        name: "browser-" + stamp + ".png",
        path: path.relative(process.cwd(), shotPath),
        mime: "image/png",
      });
    }
    const body = (await page.locator("body").innerText()).slice(0, ${MAX_BODY});
    result = {
      ok: true,
      status: response ? response.status() : null,
      url: page.url(),
      title: await page.title(),
      evaluated,
      scriptResult,
      consoleErrors,
      body,
      artifacts,
    };
  } finally {
    await page.close().catch(() => {});
    // Closing the context flushes Playwright's video recorder.
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
    if (videoDir) {
      const video = finalizeVideo(videoDir, artifactsDir, stamp);
      if (video && result) result.artifacts.push(video);
      fs.rmSync(videoDir, { recursive: true, force: true });
    }
  }
  console.log(JSON.stringify(result));
})().catch((error) => {
  console.log(JSON.stringify({ ok: false, error: String(error && error.stack ? error.stack : error) }));
  process.exit(1);
});
`;

interface BrowserInput {
	action?: unknown;
	url?: unknown;
	waitFor?: unknown;
	waitMs?: unknown;
	timeoutMs?: unknown;
	evaluate?: unknown;
	script?: unknown;
	screenshot?: unknown;
	video?: unknown;
}

interface BrowserArtifact {
	name?: unknown;
	path?: unknown;
	mime?: unknown;
	thumbnail?: unknown;
}

type BrowserResult =
	| {
			ok: true;
			status: number | null;
			url: string;
			title: string;
			evaluated?: unknown;
			scriptResult?: unknown;
			consoleErrors: string[];
			body: string;
			artifacts?: BrowserArtifact[];
	  }
	| { ok: false; error: string };

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

function optionalNumber(value: unknown, fallback: number, max: number): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
	return Math.min(Math.floor(value), max);
}

/**
 * Maps one script-reported artifact onto a stored reference. The script reports
 * paths relative to the session workspace (`<workdir>/.relay/artifacts/...`);
 * that workspace is bind-mounted, so the host path mirrors it.
 */
async function collectArtifact(workspaceRoot: string, raw: unknown): Promise<AttachmentRef | null> {
	if (!raw || typeof raw !== "object") return null;
	const value = raw as BrowserArtifact;
	const relativePath = optionalString(value.path)?.replace(/\\/g, "/");
	if (!relativePath || !relativePath.startsWith(`${ARTIFACTS_DIR}/`)) return null;
	const name = relativePath.slice(ARTIFACTS_DIR.length + 1);
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return null;
	const mime = optionalString(value.mime);
	if (!mime) return null;
	const info = await stat(join(workspaceRoot, relativePath));
	if (!info.isFile()) return null;
	const thumbnail = value.thumbnail ? await collectArtifact(workspaceRoot, value.thumbnail) : null;
	return {
		id: `workspace/${name}`,
		name: optionalString(value.name) ?? name,
		mime,
		size: info.size,
		...(thumbnail ? { thumbnail } : {}),
	};
}

export function createBrowserTool(provider: SandboxProvider): Tool {
	return {
		definition: {
			name: "browser",
			description:
				"Run a one-shot Playwright check inside the current managed box. Navigate a URL, optionally wait for a selector, evaluate a DOM expression, or run an inline async script. Use this for rendered UI verification; do not create probe .mjs files or install browsers. A full-page screenshot is captured by default and returned as a chat artifact; pass video: true to record the interaction instead.",
			parameters: {
				type: "object",
				properties: {
					action: {
						type: "string",
						enum: ["check"],
						description: "The browser check to run.",
					},
					url: {
						type: "string",
						description: "Absolute http(s) URL to open.",
					},
					waitFor: {
						type: "string",
						description: "Optional CSS selector to wait for before evaluating.",
					},
					waitMs: {
						type: "number",
						description: "Extra settle time after navigation in milliseconds (default 500).",
					},
					timeoutMs: {
						type: "number",
						description: "Navigation/selector timeout in milliseconds (default 30000).",
					},
					evaluate: {
						type: "string",
						description: "Optional JavaScript expression evaluated in the page after navigation.",
					},
					script: {
						type: "string",
						description:
							"Optional async JavaScript body evaluated in the page, e.g. `return document.title;`; return a JSON-serializable value.",
					},
					screenshot: {
						type: "boolean",
						description: "Capture a full-page screenshot (default true).",
					},
					video: {
						type: "boolean",
						description: "Record the interaction as a video (default false; heavier than a screenshot).",
					},
				},
				required: ["action", "url"],
				additionalProperties: false,
			},
		},
		execute: (input): Effect.Effect<ToolResult> =>
			Effect.gen(function* () {
				const value = (input ?? {}) as BrowserInput;
				if (value.action !== undefined && value.action !== "check") {
					return { content: 'The browser tool only supports action "check".', isError: true };
				}
				const rawUrl = optionalString(value.url);
				if (!rawUrl) return { content: "A URL is required.", isError: true };
				let parsed: URL;
				try {
					parsed = new URL(rawUrl);
				} catch {
					return { content: `Invalid URL: ${rawUrl}`, isError: true };
				}
				if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
					return { content: "The browser tool only accepts http or https URLs.", isError: true };
				}
				const config = {
					url: parsed.toString(),
					waitFor: optionalString(value.waitFor),
					waitMs: optionalNumber(value.waitMs, 500, 60_000),
					timeoutMs: optionalNumber(value.timeoutMs, 30_000, 300_000),
					evaluate: optionalString(value.evaluate),
					script: optionalString(value.script),
					screenshot: value.screenshot !== false,
					video: value.video === true,
				};
				const configBase64 = Buffer.from(JSON.stringify(config)).toString("base64");
				const scriptBase64 = Buffer.from(BROWSER_CHECK_SCRIPT).toString("base64");
				const command =
					`printf '%s' '${scriptBase64}' | base64 -d > ${SCRIPT_PATH} && ` +
					`RELAY_BROWSER_CONFIG='${configBase64}' PLAYWRIGHT_BROWSERS_PATH=/opt/playwright ` +
					`node ${SCRIPT_PATH}`;
				const result = yield* provider
					.withLease((lease) => lease.exec(command, { timeoutMs: 180_000 }))
					.pipe(
						Effect.catchTag("SandboxError", (error) =>
							Effect.succeed({
								code: 1,
								stdout: "",
								stderr: error.message,
								durationMs: 0,
								truncated: false,
							}),
						),
					);
				const line = result.stdout.trim().split("\n").at(-1) ?? "";
				let parsedResult: BrowserResult | null = null;
				try {
					parsedResult = JSON.parse(line) as BrowserResult;
				} catch {
					parsedResult = null;
				}
				if (!parsedResult) {
					return {
						content:
							`Browser check failed (exit ${result.code}).\n${result.stderr || result.stdout}`.trim(),
						isError: true,
					};
				}
				if (!parsedResult.ok) {
					return { content: `Browser check failed: ${parsedResult.error}`, isError: true };
				}
				const artifacts: AttachmentRef[] = [];
				for (const raw of parsedResult.artifacts ?? []) {
					const artifact = yield* attempt(() => collectArtifact(provider.workspace.hostPath, raw)).pipe(
						Effect.catchCause(() => Effect.succeed(null)),
					);
					if (artifact) artifacts.push(artifact);
				}
				const lines = [
					`Status: ${parsedResult.status ?? "(no response)"}`,
					`URL: ${parsedResult.url}`,
					`Title: ${parsedResult.title}`,
				];
				if (parsedResult.evaluated !== undefined) {
					lines.push(`Evaluated: ${JSON.stringify(parsedResult.evaluated)}`);
				}
				if (parsedResult.scriptResult !== undefined) {
					lines.push(`Script result: ${JSON.stringify(parsedResult.scriptResult)}`);
				}
				if (parsedResult.consoleErrors.length > 0) {
					lines.push(`Console errors:\n${parsedResult.consoleErrors.join("\n")}`);
				}
				if (parsedResult.body) lines.push(`Body:\n${parsedResult.body}`);
				if (artifacts.length > 0) {
					lines.push(
						`Artifacts:\n${artifacts.map((artifact) => `- ${artifact.name} (${artifact.mime})`).join("\n")}`,
					);
				}
				return {
					content: lines.join("\n\n"),
					...(artifacts.length > 0 ? { meta: { artifacts } } : {}),
				};
			}),
	};
}
