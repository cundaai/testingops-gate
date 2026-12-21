#!/usr/bin/env node
// [sahip 27.11, SDLC F2 madde 14] TestingOps CI kalite kapısı: deploy (ya da CI adımı) bittiğinde suite'in deploy tetikleyicisine
// olayı gönderir, koşumun kapısını (`gateUrl`) bekler ve sonucu çıkış koduyla verir. GitHub Action, Azure Pipelines görevi ve Jenkins
// örneği bu TEK betiği koşar (AGENTS.md §5.7: aynı karar tek yerden); Azure görevi derlemede bunun kopyasını alır.
//
// Girdiler suite'in "Run on deploy" penceresindekilerle aynıdır: tetikleyicinin deploy adresi ve anahtarı (TESTINGOPS_DEPLOY_KEY).
// Kurallar pencerenin kabuk adımıyla aynıdır (ui/src/lib/deploy-gate-snippets.ts): "etkilenen case yok" geçer, yok sayılan ya da
// reddedilen çağrı hattı durdurur.
//
// Uç sözleşmesi (server/src/routes/test-executions.ts):
//   POST <deploy-url> = <köken>/api/webhooks/deploy/<triggerId>   Authorization: Bearer <anahtar>   genel deploy olayı
//     202 started → { executionId, executionKey, gateUrl }   200 skipped → { gate: { state: "passed", reason } }
//     202 ignored → { reason }   409 plan_already_running   422 deploy_run_rejected   401 yanlış tetikleyici ya da anahtar
//   GET  gateUrl   Authorization: Bearer <anahtar>   → { state: pending|passed|failed, reason, passRate, minPassRate, execution }
//
// [sahip 11.12, FEAT-0219] MOBİL CI: `--app-file <APK/IPA>` verilirse olay paketle birlikte `<deploy-url>/build` ucuna multipart gider;
// paket suite'in projesine App build olur ve koşum tam o build'i kurar. Bitrise ve Appcircle adımları bu betiği koşar; CI kendi
// ortamından tanınır (`--ci`, yoksa BITRISE_BUILD_SLUG / AC_* değişkenleri) ve commit, dal, build numarası, build adresi oradan okunur.
//
// [sahip 20.12, FEAT-0214 ölçüt 77] WEB ÖNİZLEMESİ: `--preview` (TESTINGOPS_PREVIEW=true) olayı dalın önizleme deploy'u diye gönderir
// (`preview: true`, dal, adres `--app-url`, varsa PR numarası ve depo). TestingOps dalın "Preview: <dal>" ortamını açar ya da günceller ve
// koşum o ortamda koşar; açamazsa 422 ve nedeni (çıkış 1), başka ortama düşmez. Bitbucket Pipelines, Bamboo ve Jenkins'in kendi
// değişkenleri (commit, dal, PR, deploy ortamı, build numarası, depo) bayrak verilmediğinde okunur. CI'ın build sayfası (Jenkins
// BUILD_URL) hiçbir zaman uygulamanın adresi sayılmaz; yalnız build kimliğidir.
//
// Çıkış kodları: 0 kapı geçti (ya da koşum gerekmedi), 1 kapı düştü ya da koşum başlatılamadı, 2 betik ya da bağlantı hatası, zaman aşımı.
// Teslim edilemeyen girdi sessizce geçmez (AGENTS.md §5.6): reddedilen koşum, beklenmeyen cevap, zaman aşımı hep başarısızlıktır.
// Anahtar hiçbir çıktıya yazılmaz.

import { execFile } from "node:child_process";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const EXIT = { passed: 0, failed: 1, error: 2 };

const DEPLOY_PATH_RE = /^\/api\/webhooks\/deploy\/([0-9a-f-]{36})\/?$/i;

/** `--name value` ve `--name=value`; ortamdan TESTINGOPS_<NAME> ve Azure görevi için INPUT_<NAME>. Komut satırı önce gelir. */
export function readOptions(argv, env) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq > 0) args[a.slice(2, eq)] = a.slice(eq + 1);
    else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) args[a.slice(2)] = argv[++i];
    else args[a.slice(2)] = "true";
  }
  const pick = (name) => {
    const key = name.toUpperCase().replace(/-/g, "_");
    const v = args[name] ?? env[`TESTINGOPS_${key}`] ?? env[`INPUT_${key.replace(/_/g, "")}`] ?? env[`INPUT_${key}`];
    return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
  };
  const num = (name, fallback) => {
    const v = pick(name);
    if (v === null) return fallback;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number (got ${v})`);
    return n;
  };
  const deployUrl = pick("deploy-url");
  const key = pick("deploy-key");
  const missing = [!deployUrl && "--deploy-url (TESTINGOPS_DEPLOY_URL)", !key && "--deploy-key (TESTINGOPS_DEPLOY_KEY)"].filter(Boolean);
  if (missing.length) throw new Error(`missing ${missing.join(" and ")}: both are on the suite's "Run on deploy" dialog in TestingOps`);
  let parsed;
  try { parsed = new URL(deployUrl); } catch { throw new Error(`--deploy-url is not a URL: ${deployUrl}`); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new Error(`--deploy-url must be https (http only for a local server): ${deployUrl}`);
  }
  if (!DEPLOY_PATH_RE.test(parsed.pathname) || parsed.search || parsed.hash) {
    throw new Error(`--deploy-url must be the trigger's address, <TestingOps>/api/webhooks/deploy/<id> (got ${deployUrl})`);
  }
  const ci = (pick("ci") ?? detectCi(env) ?? "").toLowerCase() || null;
  const ciEnv = CI_ENV[ci] ?? {};
  const fromCi = (name) => {
    const k = ciEnv[name];
    const v = typeof k === "function" ? k(env) : k ? env[k] : undefined;
    return typeof v === "string" && v.trim() ? v.trim() : null;
  };
  const pullRequest = pick("pull-request") ?? fromCi("pullRequest");
  if (pullRequest !== null && !/^[1-9]\d*$/.test(pullRequest)) throw new Error(`--pull-request must be the pull request number (got ${pullRequest})`);
  return {
    deployUrl: `${parsed.origin}${parsed.pathname.replace(/\/$/, "")}`,
    origin: parsed.origin,
    key,
    environment: pick("environment") ?? fromCi("environment"),
    preview: ["true", "1", "yes"].includes((pick("preview") ?? "false").toLowerCase()),
    pullRequest: pullRequest === null ? null : Number(pullRequest),
    repository: pick("repository") ?? fromCi("repository"),
    status: pick("status") ?? "success",
    sha: pick("sha") ?? fromCi("sha") ?? env.GITHUB_SHA ?? env.BUILD_SOURCEVERSION ?? env.GIT_COMMIT ?? env.CI_COMMIT_SHA ?? null,
    ref: pick("ref") ?? fromCi("ref") ?? env.GITHUB_REF ?? env.BUILD_SOURCEBRANCH ?? env.GIT_BRANCH ?? env.CI_COMMIT_REF_NAME ?? null,
    version: pick("version") ?? fromCi("version"),
    appUrl: pick("app-url") ?? fromCi("url"),
    deploymentId: pick("deployment-id") ?? fromCi("id"),
    ci,
    appFile: pick("app-file"),
    changedPaths: (pick("changed-paths") ?? "").split(/[\n,]/).map((s) => s.trim()).filter(Boolean),
    wait: (pick("wait") ?? "true").toLowerCase() !== "false",
    timeoutSeconds: num("timeout", 3600),
    intervalSeconds: num("interval", 20),
  };
}

/**
 * [sahip 11.12, FEAT-0219] Mobil CI'ların kendi değişkenleri: commit, dal, build numarası (version), build sayfası (url) ve build kimliği
 * (id: aynı build'in yeniden teslimi aynı koşumu döner). Belgeler: Bitrise "Available environment variables", Appcircle "Reserved
 * variables".
 */
export const CI_ENV = {
  bitrise: { sha: "BITRISE_GIT_COMMIT", ref: "BITRISE_GIT_BRANCH", version: "BITRISE_BUILD_NUMBER", url: "BITRISE_BUILD_URL", id: "BITRISE_BUILD_SLUG" },
  // Appcircle build kimliği ve build sayfası adresi değişkeni vermez: kimlik build profili + build numarasıdır (profilde tekil).
  appcircle: {
    sha: "AC_GIT_COMMIT", ref: "AC_GIT_BRANCH", version: "AC_BUILD_NUMBER", url: null,
    id: (env) => (env.AC_BUILD_PROFILE_ID && env.AC_BUILD_NUMBER ? `${env.AC_BUILD_PROFILE_ID}:${env.AC_BUILD_NUMBER}` : null),
  },
  // [sahip 20.12, FEAT-0214 ölçüt 77] Web CI'ları. Uygulama adresi (`url`) hiçbirinde CI'dan okunmaz: build sayfası önizleme adresi
  // olursa koşumlar CI'ın sayfasında başlar (GitHub `target_url` hatası, köprü #196). Adres `--app-url` ile verilir.
  // Bitbucket Pipelines "Variables in pipelines": BITBUCKET_DEPLOYMENT_ENVIRONMENT yalnız `deployment:` adımında, BITBUCKET_PR_ID PR
  // pipeline'ında. Kimlik depo + build numarası + adım: aynı pipeline'daki iki kapı adımı aynı koşumu paylaşmaz.
  bitbucket: {
    sha: "BITBUCKET_COMMIT", ref: "BITBUCKET_BRANCH", version: "BITBUCKET_BUILD_NUMBER", url: null,
    environment: "BITBUCKET_DEPLOYMENT_ENVIRONMENT", pullRequest: "BITBUCKET_PR_ID", repository: "BITBUCKET_REPO_FULL_NAME",
    id: (env) => (env.BITBUCKET_BUILD_NUMBER
      ? `${env.BITBUCKET_REPO_FULL_NAME ?? env.BITBUCKET_REPO_UUID ?? "bitbucket"}#${env.BITBUCKET_BUILD_NUMBER}${env.BITBUCKET_STEP_UUID ? `/${env.BITBUCKET_STEP_UUID}` : ""}`
      : null),
  },
  // Bamboo: plan değişkenleri `bamboo_` önekiyle ortama gelir (ör. bamboo.planRepository.revision → bamboo_planRepository_revision).
  bamboo: {
    sha: (env) => env.bamboo_planRepository_revision || env.bamboo_repository_revision_number,
    ref: (env) => env.bamboo_planRepository_branchName || env.bamboo_repository_branch_name || env.bamboo_planRepository_branch,
    version: "bamboo_buildNumber", url: null, environment: "bamboo_deploy_environment", pullRequest: "bamboo_repository_pr_key",
    repository: "bamboo_planRepository_repositoryUrl",
    id: (env) => env.bamboo_buildResultKey
      || (env.bamboo_deploy_release && env.bamboo_deploy_environment ? `${env.bamboo_deploy_project ?? ""}:${env.bamboo_deploy_environment}:${env.bamboo_deploy_release}` : null),
  },
  // Jenkins: çok dallı hatta BRANCH_NAME (PR build'inde "PR-12"; dal CHANGE_BRANCH, numara CHANGE_ID), git eklentisinde GIT_BRANCH
  // ("origin/feature/x": uzak adın öneki atılır). BUILD_URL build'in kimliğidir, uygulamanın adresi değildir.
  jenkins: {
    sha: "GIT_COMMIT", version: "BUILD_NUMBER", url: null, pullRequest: "CHANGE_ID", repository: "GIT_URL", id: "BUILD_URL",
    ref: (env) => env.CHANGE_BRANCH || env.BRANCH_NAME || (env.GIT_BRANCH ?? "").replace(/^(?:refs\/remotes\/)?origin\//, ""),
  },
};

/**
 * Ortamdan CI: Bitrise her build'de BITRISE_BUILD_SLUG, Appcircle AC_BUILD_PROFILE_ID ve AC_OUTPUT_DIR verir. [sahip 20.12] Bitbucket
 * Pipelines BITBUCKET_BUILD_NUMBER, Bamboo bamboo_buildKey / bamboo_planKey / bamboo_deploy_environment, Jenkins JENKINS_URL.
 */
export function detectCi(env) {
  if (env.BITRISE_BUILD_SLUG || env.BITRISE_IO) return "bitrise";
  if (env.AC_BUILD_PROFILE_ID || env.AC_OUTPUT_DIR) return "appcircle";
  if (env.BITBUCKET_BUILD_NUMBER) return "bitbucket";
  if (env.bamboo_buildKey || env.bamboo_planKey || env.bamboo_deploy_environment) return "bamboo";
  if (env.JENKINS_URL || env.JENKINS_HOME) return "jenkins";
  return null;
}

/** Genel deploy olayının gövdesi (server/src/services/test-execution/deploy-triggers.ts parseDeployEvent, "generic"). */
export function deployBody(opts) {
  const body = { status: opts.status };
  if (opts.environment) body.environment = opts.environment;
  if (opts.sha) body.sha = opts.sha;
  if (opts.ref) body.ref = opts.ref;
  if (opts.version) body.version = opts.version;
  if (opts.appUrl) body.url = opts.appUrl;
  if (opts.deploymentId) body.id = opts.deploymentId;
  if (opts.changedPaths.length) body.changedPaths = opts.changedPaths;
  if (opts.ci === "bitrise" || opts.ci === "appcircle") body.ci = opts.ci;
  // [sahip 20.12, FEAT-0214 ölçüt 77] Önizleme isteği ve dalın kimliği (sunucu kabul / ret kararını kendisi verir).
  if (opts.preview) body.preview = true;
  if (opts.pullRequest) body.pullRequest = opts.pullRequest;
  if (opts.repository) body.repository = opts.repository;
  return body;
}

/** [sahip 11.12, FEAT-0219] Paketli olay: aynı alanlar multipart'ta (liste satır satır) ve `file`. */
export function deployForm(opts, bytes) {
  const form = new FormData();
  for (const [k, v] of Object.entries(deployBody(opts))) form.append(k, Array.isArray(v) ? v.join("\n") : String(v));
  form.append("file", new Blob([bytes], { type: "application/octet-stream" }), basename(opts.appFile));
  return form;
}

async function readJson(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { error: text.slice(0, 300) || `HTTP ${res.status}` }; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Olayı gönderir, gerekirse kapıyı bekler. `deps` testlerde sahte fetch, saat ve uyku verir.
 * @returns {Promise<{ code: number, lines: string[], gate?: object }>}
 */
export async function runGate(opts, deps = {}) {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? (() => Date.now());
  const wait = deps.sleep ?? sleep;
  const lines = [];
  const say = (s) => { lines.push(s); deps.log?.(s); };
  const headers = { Authorization: `Bearer ${opts.key}`, "Content-Type": "application/json", Accept: "application/json", "User-Agent": "testingops-gate/1" };

  let res;
  try {
    if (opts.appFile) {
      // Paket yoksa koşum başlatılmaz: CI'ın derlemediği bir paketin yerine projenin eski paketi sınanmasın (AGENTS.md §5.6).
      let bytes;
      try { bytes = await (deps.readFile ?? readFile)(opts.appFile); } catch (err) {
        say(`The app file ${opts.appFile} could not be read: ${err instanceof Error ? err.message : String(err)}. No run was started.`);
        return { code: EXIT.error, lines };
      }
      say(`Uploading ${basename(opts.appFile)} (${Math.round(bytes.length / 1024 / 1024 * 10) / 10} MB) to TestingOps.`);
      const { "Content-Type": _json, ...uploadHeaders } = headers;
      res = await fetchImpl(`${opts.deployUrl}/build`, { method: "POST", headers: uploadHeaders, body: deployForm(opts, bytes) });
    } else {
      res = await fetchImpl(opts.deployUrl, { method: "POST", headers, body: JSON.stringify(deployBody(opts)) });
    }
  } catch (err) {
    say(`TestingOps could not be reached at ${opts.origin}: ${err instanceof Error ? err.message : String(err)}`);
    return { code: EXIT.error, lines };
  }
  const body = await readJson(res);
  if (res.status === 401) { say("TestingOps refused the call: the deploy address or its key is wrong (401)."); return { code: EXIT.error, lines }; }
  if (res.status === 409) { say(`The run was not started: ${body.error ?? "the suite is already running"} (409).`); return { code: EXIT.failed, lines }; }
  if (res.status === 422) { say(`The run was refused: ${body.error ?? "unknown reason"} (422). This is not a pass.`); return { code: EXIT.failed, lines }; }
  if (res.status === 400 || res.status === 413) { say(`TestingOps refused the build: ${body.error ?? "bad request"} (${res.status}).`); return { code: EXIT.failed, lines }; }
  if (!res.ok) { say(`TestingOps answered ${res.status}: ${body.error ?? "unexpected answer"}`); return { code: EXIT.error, lines }; }

  if (body.build?.id) say(`The build ${body.build.fileName ?? ""}${body.build.versionName ? ` ${body.build.versionName}` : ""} is in TestingOps${body.build.created === false ? " (the same package was already there)" : ""}.`);
  if (body.started === false) {
    if (body.gate?.state === "passed") { say(`No run needed: ${body.gate.reason ?? "the change reaches no case"}. Gate passed.`); return { code: EXIT.passed, lines, gate: body.gate }; }
    // Yok sayılan olay (başarısız deploy, başka ortam…): koşum yok, kapı da yok. Bunu geçti saymak seçimi gizlerdi.
    say(`TestingOps ignored this event: ${body.reason ?? "no reason given"}. No run was started, so there is no gate to pass.`);
    return { code: EXIT.failed, lines };
  }
  const startedReport = typeof body.reportUrl === "string" ? body.reportUrl : null;
  if (!body.gateUrl || !body.executionId) { say("TestingOps started no run and gave no gate address; treating it as a failure."); return { code: EXIT.error, lines }; }
  if (body.preview && typeof body.preview === "object" && body.preview.key) {
    say(`Preview environment ${body.preview.key} ${body.preview.created ? "opened" : "updated"} for this branch.`);
  }
  say(`TestingOps started ${body.executionKey ?? body.executionId}${body.reused ? " (an earlier run of the same deployment)" : ""}${typeof body.cases === "number" ? ` with ${body.cases} case(s)` : ""}.`);
  if (!opts.wait) { say("Not waiting for the gate (--wait false)."); return { code: EXIT.passed, lines }; }

  let gateUrl;
  try {
    gateUrl = new URL(body.gateUrl);
  } catch {
    say(`The gate address is not a URL: ${body.gateUrl}`); return { code: EXIT.error, lines };
  }
  // Anahtar yalnız aynı TestingOps'a gider: başka konağa yönlendiren kapı adresi kullanılmaz.
  if (gateUrl.origin !== opts.origin) { say(`The gate address points to another host (${gateUrl.origin}); refusing to send the key there.`); return { code: EXIT.error, lines }; }

  const deadline = now() + opts.timeoutSeconds * 1000;
  let last = "";
  for (;;) {
    let gate;
    try {
      const r = await fetchImpl(gateUrl.toString(), { method: "GET", headers: { Authorization: headers.Authorization, Accept: "application/json", "User-Agent": headers["User-Agent"] } });
      gate = await readJson(r);
      if (!r.ok) { say(`The gate answered ${r.status}: ${gate.error ?? "unexpected answer"}`); return { code: EXIT.error, lines }; }
    } catch (err) {
      say(`The gate could not be read: ${err instanceof Error ? err.message : String(err)}`);
      return { code: EXIT.error, lines };
    }
    const reportUrl = typeof gate.reportUrl === "string" ? gate.reportUrl : startedReport;
    if (gate.state === "passed") { say(`Gate passed: ${gate.reason}`); if (reportUrl) say(`Report: ${reportUrl}`); return { code: EXIT.passed, lines, gate, reportUrl }; }
    if (gate.state === "failed") { say(`Gate failed: ${gate.reason}`); if (reportUrl) say(`Report: ${reportUrl}`); return { code: EXIT.failed, lines, gate, reportUrl }; }
    if (gate.state !== "pending") { say(`The gate answered an unknown state: ${String(gate.state)}`); return { code: EXIT.error, lines, gate }; }
    if (gate.reason && gate.reason !== last) { say(`Waiting: ${gate.reason}`); last = gate.reason; }
    if (now() + opts.intervalSeconds * 1000 > deadline) {
      say(`The gate did not finish within ${opts.timeoutSeconds} s; the run goes on in TestingOps. Treating it as a failure.`);
      return { code: EXIT.error, lines, gate };
    }
    await wait(opts.intervalSeconds * 1000);
  }
}

/**
 * [sahip 11.12, FEAT-0219 Faz 1b] Sonucu CI'ın kendi ekranına yazar. Bitrise: build sayfasına annotation (`bitrise :annotations`) ve
 * sonraki adımlar için çıktı (`envman`). Appcircle: sonraki adımlar için `$AC_ENV_FILE_PATH`'e değişken ve build artifact'ı olarak
 * `$AC_OUTPUT_DIR/testingops-gate.md`. Yazılamazsa yalnız uyarı: kapının hükmü çıkış kodudur, not onu değiştirmez.
 */
export function gateSummary(result) {
  const state = result.code === EXIT.passed ? "passed" : result.code === EXIT.failed ? "failed" : "error";
  const reason = result.gate?.reason ?? result.lines[result.lines.length - 1] ?? "";
  const title = state === "passed" ? "TestingOps gate passed" : state === "failed" ? "TestingOps gate failed" : "TestingOps gate could not decide";
  const markdown = [`**${title}**`, reason, ...(result.reportUrl ? [`[Open the run report](${result.reportUrl})`] : [])].filter(Boolean).join("\n\n");
  return { state, markdown, reportUrl: result.reportUrl ?? null };
}

const run = (cmd, args) => new Promise((resolveRun, rejectRun) => {
  execFile(cmd, args, { timeout: 30_000 }, (err) => (err ? rejectRun(err) : resolveRun()));
});

export async function publishOutcome(opts, result, env, deps = {}) {
  const exec = deps.exec ?? run;
  const append = deps.appendFile ?? appendFile;
  const write = deps.writeFile ?? writeFile;
  const warn = deps.log ?? (() => {});
  const summary = gateSummary(result);
  const done = [];
  if (opts.ci === "bitrise") {
    try {
      await exec("bitrise", [":annotations", "annotate", summary.markdown, "--style", summary.state === "passed" ? "success" : "error", "--context", "testingops-gate"]);
      done.push("annotation");
    } catch (err) { warn(`The Bitrise annotation could not be written: ${err instanceof Error ? err.message : String(err)}`); }
    try {
      await exec("envman", ["add", "--key", "TESTINGOPS_GATE_STATE", "--value", summary.state]);
      if (summary.reportUrl) await exec("envman", ["add", "--key", "TESTINGOPS_REPORT_URL", "--value", summary.reportUrl]);
      done.push("outputs");
    } catch (err) { warn(`The Bitrise step outputs could not be written: ${err instanceof Error ? err.message : String(err)}`); }
  }
  if (opts.ci === "appcircle") {
    try {
      if (env.AC_ENV_FILE_PATH) {
        await append(env.AC_ENV_FILE_PATH, `TESTINGOPS_GATE_STATE=${summary.state}\n${summary.reportUrl ? `TESTINGOPS_REPORT_URL=${summary.reportUrl}\n` : ""}`);
        done.push("outputs");
      }
      if (env.AC_OUTPUT_DIR) {
        await write(join(env.AC_OUTPUT_DIR, "testingops-gate.md"), `${summary.markdown}\n`);
        done.push("artifact");
      }
    } catch (err) { warn(`The Appcircle outputs could not be written: ${err instanceof Error ? err.message : String(err)}`); }
  }
  return done;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let opts;
  try {
    opts = readOptions(argv, env);
  } catch (err) {
    process.stderr.write(`testingops-gate: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.error;
  }
  const result = await runGate(opts, { log: (s) => process.stdout.write(`${s}\n`) });
  if (opts.ci) await publishOutcome(opts, result, env, { log: (s) => process.stdout.write(`${s}\n`) });
  // Azure Pipelines görev sonucunu bu satırdan okur; başka ortamda zararsız bir satırdır.
  if (env.TF_BUILD === "True" || env.TF_BUILD === "true") {
    const status = result.code === EXIT.passed ? "Succeeded" : "Failed";
    process.stdout.write(`##vso[task.complete result=${status};]${result.lines[result.lines.length - 1] ?? ""}\n`);
  }
  return result.code;
}

/**
 * [sahip 11.12, FEAT-0219] Doğrudan mı koşuluyor? Node modülün adresini gerçek yoluyla verir; betik symlink'li bir yoldan çağrılınca
 * (macOS'ta /var → /private/var, CI'ın bağladığı adım klasörü) düz karşılaştırma tutmuyor, betik hiçbir şey yapmadan 0 ile çıkıyordu:
 * kapı koşum olmadan "geçti" olurdu (AGENTS.md §5.6). İki yol da gerçek yola çevrilerek karşılaştırılır.
 */
export function isDirectRun(moduleUrl, argv1) {
  if (!argv1) return false;
  const real = (p) => { try { return realpathSync(p); } catch { return p; } };
  return real(fileURLToPath(moduleUrl)) === real(argv1);
}

if (isDirectRun(import.meta.url, process.argv[1])) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    process.stderr.write(`testingops-gate: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = EXIT.error;
  });
}

