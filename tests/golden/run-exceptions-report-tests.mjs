import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const fixtureDir = path.join(projectRoot, "outputs", "aqp-golden-suite");
const requestedOutput = process.argv.includes("--output-dir")
  ? process.argv[process.argv.indexOf("--output-dir") + 1]
  : null;
const outputDir = requestedOutput
  ? path.resolve(requestedOutput)
  : await fs.mkdtemp(path.join(os.tmpdir(), "aqp-exception-reports-"));
await fs.mkdir(outputDir, { recursive: true });

const mime = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
const server = http.createServer(async (req, res) => {
  try {
    const requestPath = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
    const relative = requestPath === "/" ? "index.html" : requestPath.replace(/^\/+/, "");
    const filename = path.resolve(projectRoot, relative);
    if (!filename.startsWith(projectRoot + path.sep)) throw new Error("outside project root");
    const body = await fs.readFile(filename);
    res.writeHead(200, { "Content-Type": mime[path.extname(filename)] || "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
});
const directFile = process.argv.includes("--file");
if (!directFile) await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const entry = directFile
  ? pathToFileURL(path.join(projectRoot, "index.html"))
  : new URL(`http://127.0.0.1:${server.address().port}/index.html`);

function closeEnough(actual, expected, tolerance, label) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: expected ${expected}, received ${actual}`);
}

function independentReference(source, exceptions) {
  const n = source.students.length;
  const nQ = source.key.length;
  const scored = source.students.map(student => source.key.map((key, idx) => {
    const exc = exceptions[idx] || { disposition: "include", altKeys: [] };
    if (exc.disposition === "delete") return 0;
    const response = String(student.outcomes[idx] || "").toUpperCase();
    return response === String(key || "").toUpperCase() || (exc.altKeys || []).includes(response) ? 1 : 0;
  }));
  const totals = scored.map(row => row.reduce((sum, value, idx) => {
    return exceptions[idx]?.disposition === "delete" ? sum : sum + value;
  }, 0));
  const effectiveQuestions = nQ - Object.values(exceptions).filter(exc => exc.disposition !== "include").length;
  const meanTotal = totals.reduce((a, b) => a + b, 0) / n;
  const sdTotal = Math.sqrt(totals.reduce((sum, value) => sum + (value - meanTotal) ** 2, 0) / n);
  const items = source.key.map((_, idx) => {
    if (exceptions[idx]?.disposition === "delete") return { difficulty: null, discrimination: null };
    const values = scored.map(row => row[idx]);
    const difficulty = values.reduce((a, b) => a + b, 0) / n;
    let discrimination = 0;
    if (difficulty > 0 && difficulty < 1 && sdTotal > 0) {
      const sdItem = Math.sqrt(difficulty * (1 - difficulty));
      const covariance = values.reduce((sum, value, row) => {
        return sum + (value - difficulty) * (totals[row] - meanTotal);
      }, 0) / n;
      discrimination = covariance / (sdItem * sdTotal);
    }
    return { difficulty, discrimination };
  });
  const nonDeleted = source.key.map((_, idx) => idx).filter(idx => exceptions[idx]?.disposition !== "delete");
  const itemVariances = nonDeleted.map(idx => {
    const values = scored.map(row => row[idx]);
    const mean = values.reduce((a, b) => a + b, 0) / n;
    return values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / n;
  });
  const alphaTotals = scored.map(row => nonDeleted.reduce((sum, idx) => sum + row[idx], 0));
  const alphaMean = alphaTotals.reduce((a, b) => a + b, 0) / n;
  const totalVariance = alphaTotals.reduce((sum, value) => sum + (value - alphaMean) ** 2, 0) / n;
  const k = nonDeleted.length;
  const alpha = totalVariance === 0 ? 0 : (k / (k - 1)) * (1 - itemVariances.reduce((a, b) => a + b, 0) / totalVariance);
  return {
    effectiveQuestions,
    averagePct: totals.reduce((a, b) => a + b, 0) / n / effectiveQuestions * 100,
    alpha,
    totals,
    items,
  };
}

function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", quoted = false;
  const input = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"' && input[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ""; }
    else if (ch === '\n') { row.push(cell.replace(/\r$/, "")); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell.replace(/\r$/, "")); rows.push(row); }
  return rows;
}

async function saveDownload(page, trigger, expectedExtension) {
  const downloadPromise = page.waitForEvent("download", { timeout: 30000 });
  await page.evaluate(trigger);
  const download = await downloadPromise;
  const suggested = download.suggestedFilename();
  assert.equal(path.extname(suggested).toLowerCase(), expectedExtension);
  const target = path.join(outputDir, suggested);
  await download.saveAs(target);
  return target;
}

async function inspectDocx(page, filename) {
  const bytes = await fs.readFile(filename);
  return page.evaluate(async base64 => {
    const raw = atob(base64);
    const data = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i);
    const zip = await JSZip.loadAsync(data);
    const documentXml = await zip.file("word/document.xml").async("string");
    const stylesXml = await zip.file("word/styles.xml").async("string");
    const text = documentXml
      .replace(/<w:tab\s*\/>/g, "\t")
      .replace(/<\/w:p>/g, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"');
    return {
      text,
      chartDescriptions: [...documentXml.matchAll(/<wp:docPr[^>]* descr="([^"]+)"/g)].map(match => match[1]),
      tableCount: (documentXml.match(/<w:tbl>/g) || []).length,
      tableGridCount: (documentXml.match(/<w:tblGrid>/g) || []).length,
      hasStyles: stylesXml.includes('w:styleId="Normal"') && stylesXml.includes('w:styleId="TableGrid"'),
      hasDocument: !!zip.file("word/document.xml"),
      hasContentTypes: !!zip.file("[Content_Types].xml"),
      sectionCount: (documentXml.match(/<w:sectPr>/g) || []).length,
      hasLandscape: /<w:pgSz[^>]*w:orient="landscape"/.test(documentXml),
      repeatingHeaders: (documentXml.match(/<w:tblHeader\/>/g) || []).length,
      hasAmberReviewFill: documentXml.includes('w:fill="FFF0CF"'),
      hasAptosDisplayRuns: documentXml.includes('w:ascii="Aptos Display"'),
      hasGarnetHeadings: documentXml.includes('<w:color w:val="A31515"/>'),
    };
  }, bytes.toString("base64"));
}

async function saveBuiltDistractorDocx(page, mode) {
  const base64 = await page.evaluate(async reportMode => {
    const data = buildDistractorReportData();
    const body = buildDistractorDocxBody(reportMode, data);
    const finalSectPr = reportMode === "full"
      ? '<w:sectPr><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/><w:pgMar w:top="792" w:right="792" w:bottom="792" w:left="792" w:header="360" w:footer="360" w:gutter="0"/></w:sectPr>'
      : null;
    const blob = await buildDocx(body, null, "Distractor Analysis Report", null, { finalSectPr });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }, mode);
  const target = path.join(outputDir, `Synthetic_Exception_Report_Exam_Distractor_Analysis_${mode === "full" ? "Full" : "Findings"}.docx`);
  await fs.writeFile(target, Buffer.from(base64, "base64"));
  return target;
}

let browser;
try {
  browser = await chromium.launch({ headless: true, channel: "chrome" });
  const page = await browser.newPage({ acceptDownloads: true });
  const alerts = [];
  const pageErrors = [];
  page.on("dialog", async dialog => { alerts.push(dialog.message()); await dialog.dismiss(); });
  page.on("pageerror", error => pageErrors.push(error.message));
  const externalRequests = [];
  await page.context().route(/^https?:/, route => {
    const url = new URL(route.request().url());
    if (url.origin === entry.origin) return route.continue();
    externalRequests.push(url.origin);
    return route.abort();
  });
  const blockedResources = [];
  await page.exposeFunction("recordCspViolation", directive => blockedResources.push(directive));
  await page.addInitScript(() => document.addEventListener("securitypolicyviolation", event => {
    window.recordCspViolation(event.effectiveDirective);
  }));
  await page.goto(entry.href, { waitUntil: "load" });
  assert.deepEqual(await page.evaluate(() => [window.XLSX?.version, window.JSZip?.version]), ["0.20.3", "3.10.1"]);
  await page.waitForFunction(() => typeof XLSX !== "undefined" && typeof JSZip !== "undefined");

  await page.evaluate(() => {
    localStorage.clear();
    G_ANALYSIS_TYPE = "both";
    G_SOURCE = "qm";
    G_DIF_ENABLED = true;
    document.getElementById("eng-code").value = "E";
    document.getElementById("fre-code").value = "F";
    document.getElementById("exam-title").value = "Synthetic Exception Report Exam";
    document.getElementById("exam-date").value = "2026-09-25";
    document.getElementById("coordinator-name").value = "Synthetic Coordinator";
  });
  await page.setInputFiles("#fi-main", path.join(fixtureDir, "golden_qm_results.xlsx"));
  await page.waitForFunction(() => G.students?.length === 40 && G.nQ === 12);
  await page.setInputFiles("#fi-key", path.join(fixtureDir, "golden_answer_key.xlsx"));
  await page.waitForFunction(() => G.key?.length === 12);
  await page.setInputFiles("#combined-fb-file-input", path.join(fixtureDir, "golden_feedback.xlsx"));
  await page.waitForFunction(() => FB.parsed?.length > 0);
  await page.evaluate(() => { runFeedbackAnalysis(); _runAnalysis(); });
  await page.waitForFunction(() => G._lastN === 40 && G.mcq?.length === 12 && FB.ready === true);

  const source = await page.evaluate(() => ({
    key: G.key.slice(),
    students: G.students.map(student => ({ outcomes: student.outcomes.slice() })),
  }));
  const exceptions = {
    1: { disposition: "credit", reason: "Golden credit decision", altKeys: [], altReason: "" },
    2: { disposition: "delete", reason: "Golden delete decision", altKeys: [], altReason: "" },
    3: { disposition: "include", reason: "", altKeys: ["B"], altReason: "Golden alternate-key decision" },
  };
  const reference = independentReference(source, exceptions);

  await page.evaluate(exc => {
    G.exclusions = exc;
    _runAnalysis();
  }, exceptions);
  await page.waitForFunction(() => G.mcq?.[1]?.excluded === "credit" && G.mcq?.[2]?.excluded === "delete" && G.mcq?.[3]?.altKeys?.includes("B"));

  const calculated = await page.evaluate(() => ({
    averagePct: G._lastAvg,
    alpha: G._lastAlpha,
    totals: G.students.map(student => student.kt),
    items: G.mcq.map(item => ({
      difficulty: item.p,
      discrimination: item.rpbis,
      disposition: item.excluded || "include",
      altKeys: item.altKeys || [],
      flag: item.flag,
    })),
    difNumbers: G.dif.map(item => item.num),
    scoreValidation: { ...G._scoreValidation },
  }));
  closeEnough(calculated.averagePct, reference.averagePct, 1e-10, "post-exception exam average");
  closeEnough(calculated.alpha, reference.alpha, 1e-10, "post-exception Cronbach alpha");
  assert.deepEqual(calculated.totals, reference.totals);
  for (let idx = 0; idx < reference.items.length; idx++) {
    assert.equal(calculated.items[idx].difficulty, reference.items[idx].difficulty, `Q${idx + 1} difficulty`);
    if (reference.items[idx].discrimination === null) {
      assert.equal(calculated.items[idx].discrimination, null, `Q${idx + 1} discrimination`);
    } else {
      closeEnough(calculated.items[idx].discrimination, reference.items[idx].discrimination, 1e-10, `Q${idx + 1} discrimination`);
    }
  }
  assert.equal(calculated.items[1].disposition, "credit");
  assert.equal(calculated.items[1].flag, "");
  assert.equal(calculated.items[2].disposition, "delete");
  assert.deepEqual(calculated.items[3].altKeys, ["B"]);
  assert.ok(!calculated.difNumbers.includes(2), "credited question must be absent from DIF");
  assert.ok(!calculated.difNumbers.includes(3), "deleted question must be absent from DIF");

  const nearThreshold = await page.evaluate(() => computeNearThreshold().map(item => ({
    number: item.r.num,
    signals: item.signals.map(signal => signal.id),
    category: _ntItemToFlag(item),
  })));
  assert.ok(nearThreshold.length > 0, "exception scenario must produce at least one Near Threshold item");
  const chosen = [];
  const mcqNear = nearThreshold.find(item => item.signals.some(signal => signal !== "dif_b"));
  const difNear = nearThreshold.find(item => item.signals.includes("dif_b"));
  if (mcqNear) chosen.push(mcqNear);
  if (difNear && !chosen.some(item => item.number === difNear.number)) chosen.push(difNear);
  assert.ok(chosen.length > 0);
  for (const item of chosen) await page.evaluate(number => toggleNtItem(number), item.number);
  await page.evaluate(() => { _reviewState[1] = true; saveSession(); });

  const reportState = await page.evaluate(() => {
    renderDistractorReport("findings");
    renderDistractorReport("full");
    const report = id => ({
      text: document.getElementById(id).innerText,
      fontFamily: getComputedStyle(document.querySelector(`#${id} .da-report-root`) || document.getElementById(id)).fontFamily,
      firstColumnShadow: getComputedStyle(document.querySelector(`#${id} .da-rpt-table tbody td:first-child`) || document.getElementById(id)).boxShadow,
      tables: [...document.querySelectorAll(`#${id} table`)].map(table =>
        [...table.rows].map(row => [...row.cells].map(cell => cell.innerText.trim()))),
    });
    return {
      included: Object.keys(_ntIncluded).map(Number).sort((a, b) => a - b),
      mcq: report("mcq-report"),
      dif: report("dif-report"),
      full: report("full-report"),
      feedback: report("feedback-report"),
      distractorFindings: report("distractor-findings-report"),
      distractorFull: report("distractor-full-report"),
      draft: JSON.parse(AQPEnv.storage.getItem("aqp-draft")),
    };
  });
  assert.deepEqual(reportState.included, chosen.map(item => item.number).sort((a, b) => a - b));
  assert.match(reportState.mcq.text, /Golden credit decision/);
  assert.match(reportState.mcq.text, /Golden delete decision/);
  assert.match(reportState.mcq.text, /Golden alternate-key decision/);
  assert.match(reportState.full.text, /Golden credit decision/);
  assert.match(reportState.full.text, /Golden delete decision/);
  assert.match(reportState.full.text, /Golden alternate-key decision/);
  assert.match(reportState.feedback.text, /Student Feedback Report/);
  assert.match(reportState.distractorFindings.text, /Distractor Analysis Report/);
  assert.match(reportState.distractorFindings.text, /About the options shown/);
  assert.doesNotMatch(reportState.distractorFindings.text, /Compact all question appendix/);
  assert.match(reportState.distractorFull.text, /Compact all question appendix/);
  assert.match(reportState.distractorFull.text, /does not confirm that the option was offered/);
  assert.match(reportState.distractorFindings.fontFamily, /Aptos|Inter|Calibri|Segoe UI/i);
  assert.doesNotMatch(reportState.distractorFindings.fontFamily, /Georgia/i);
  assert.equal(reportState.distractorFull.fontFamily, reportState.distractorFindings.fontFamily);
  assert.equal(reportState.distractorFindings.firstColumnShadow, "none");
  assert.equal(reportState.distractorFull.firstColumnShadow, "none");
  assert.equal(Object.keys(reportState.draft.ntIncluded).length, chosen.length);
  assert.equal(reportState.draft.G.exclusions[1].disposition, "credit");
  assert.equal(reportState.draft.G.exclusions[2].disposition, "delete");
  for (const item of chosen) {
    const target = item.category.isDif ? reportState.dif : reportState.mcq;
    assert.ok(target.tables.some(table => table.some(row => row[0] === String(item.number))), `Near Threshold Q${item.number} must appear in its report table`);
  }

  const mcqCsvPath = await saveDownload(page, () => doExport("mcq"), ".csv");
  const difCsvPath = await saveDownload(page, () => doExport("dif"), ".csv");
  const sessionCsvPath = await saveDownload(page, () => exportSessionRecord(), ".csv");
  const jsonPath = await saveDownload(page, () => exportSessionJSON(), ".json");
  const backupPath = await saveDownload(page, () => exportPortableSession(), ".json");
  const mcqDocxPath = await saveDownload(page, () => doExportReport("mcq"), ".docx");
  const difDocxPath = await saveDownload(page, () => doExportReport("dif"), ".docx");
  const fullDocxPath = await saveDownload(page, () => doExportReport("full"), ".docx");
  const feedbackDocxPath = await saveDownload(page, () => exportFeedbackReport(), ".docx");
  const distractorFullDocxPath = await saveDownload(page, () => exportDistractorReport("full"), ".docx");
  const distractorFindingsDocxPath = await saveBuiltDistractorDocx(page, "findings");

  const mcqCsv = parseCsv(await fs.readFile(mcqCsvPath, "utf8"));
  assert.equal(mcqCsv.length, 13);
  assert.equal(mcqCsv[0][0], "Question #");
  assert.equal(mcqCsv[2][0], "2");
  assert.equal(mcqCsv[3][4], "—");
  closeEnough(Number(mcqCsv[4][4]), reference.items[3].difficulty, 0.0005, "MCQ CSV alternate-key difficulty");

  const difCsv = parseCsv(await fs.readFile(difCsvPath, "utf8"));
  const difCsvNumbers = difCsv.slice(1).map(row => Number(row[0]));
  assert.ok(!difCsvNumbers.includes(2));
  assert.ok(!difCsvNumbers.includes(3));
  assert.deepEqual(difCsvNumbers, calculated.difNumbers);
  const suppressionColumn = difCsv[0].indexOf("Suppression Reason");
  assert.ok(difCsv.slice(1).some(row => row[suppressionColumn]), "the DIF CSV must carry suppression reasons");

  const sessionCsv = parseCsv(await fs.readFile(sessionCsvPath, "utf8"));
  const summaryHeaderIndex = sessionCsv.findIndex(row => row[0] === "Export Version");
  const summaryHeaders = sessionCsv[summaryHeaderIndex];
  const summaryValues = sessionCsv[summaryHeaderIndex + 1];
  assert.equal(Number(summaryValues[summaryHeaders.indexOf("Effective Questions")]), reference.effectiveQuestions);
  const questionHeaderIndex = sessionCsv.findIndex(row => row[0] === "Q #");
  const questionHeaders = sessionCsv[questionHeaderIndex];
  const questionRows = sessionCsv.slice(questionHeaderIndex + 1, questionHeaderIndex + 13);
  const q2 = questionRows.find(row => row[0] === "2");
  const q3 = questionRows.find(row => row[0] === "3");
  const q4 = questionRows.find(row => row[0] === "4");
  assert.equal(q2[questionHeaders.indexOf("Disposition")], "Credit");
  assert.equal(q3[questionHeaders.indexOf("Disposition")], "Delete");
  assert.equal(q3[questionHeaders.indexOf("Difficulty (p)")], "");
  assert.equal(q4[questionHeaders.indexOf("Alt Keys")], "B");

  const json = JSON.parse(await fs.readFile(jsonPath, "utf8"));
  assert.equal(json.summary.effectiveQuestions, reference.effectiveQuestions);
  assert.equal(json.dif.status, "available");
  assert.ok(json.audit.difSuppressions.length > 0);
  assert.equal(json.scoreDistribution.overall.reduce((sum, count) => sum + count, 0), 40);
  assert.equal(json.summary.creditedCount, 1);
  assert.equal(json.summary.deletedCount, 1);
  assert.equal(json.questions.find(item => item.number === 2).disposition, "credit");
  assert.equal(json.questions.find(item => item.number === 3).disposition, "delete");
  assert.deepEqual(json.questions.find(item => item.number === 4).altKeys, ["B"]);
  assert.ok(!JSON.stringify(json).includes("outcomes"));
  assert.ok(!JSON.stringify(json).includes("studentId"));

  const backup = JSON.parse(await fs.readFile(backupPath, "utf8"));
  assert.equal(backup.fileType, "aqp-portable-session");
  assert.equal(backup.schemaVersion, 1);
  assert.equal(backup.privacy.studentIdentifiersIncluded, false);
  assert.equal(backup.privacy.studentResponsesIncluded, true);
  assert.equal(backup.privacy.feedbackTextIncluded, true);
  assert.equal(backup.session.G.students.length, 40);
  assert.equal(backup.session.G.students[0].outcomes.length, 12);
  for (const student of backup.session.G.students) {
    for (const forbidden of ["id", "name", "first", "last"]) assert.ok(!(forbidden in student));
  }
  assert.equal(backup.session.G.exclusions[1].disposition, "credit");
  assert.equal(backup.session.reviewState[1], true);
  assert.equal(Object.keys(backup.session.ntIncluded).length, chosen.length);

  const validationErrors = await page.evaluate(payload => {
    const message = value => { try { validatePortableSession(value); return ""; } catch (error) { return error.message; } };
    const mutate = fn => { const copy = structuredClone(payload); fn(copy.session); return message(copy); };
    return {
      aggregate: message({ meta: {}, summary: {} }),
      future: message({ ...payload, schemaVersion: 999 }),
      malformed: message({ ...payload, session: { ...payload.session, G: { ...payload.session.G, key: [] } } }),
      invalidKey: mutate(session => { session.G.key[0] = "z"; }),
      invalidResponse: mutate(session => { session.G.students[0].outcomes[0] = "z"; }),
      invalidScore: mutate(session => { session.G.students[0].qmScores[0] = 2; }),
      invalidException: mutate(session => { session.G.exclusions[999] = { disposition: "delete" }; }),
      invalidFeedbackStatus: mutate(session => { session.FB.parsed[0].status = "unknown"; }),
      invalidFeedbackQuestion: mutate(session => { session.FB.parsed[0].qNums = [999]; }),
      invalidReviewQuestion: mutate(session => { session.reviewState[999] = true; }),
    };
  }, backup);
  assert.match(validationErrors.aggregate, /report-only Analysis record/);
  assert.match(validationErrors.future, /newer AQP format/);
  assert.match(validationErrors.malformed, /answer key does not match/);
  assert.match(validationErrors.invalidKey, /unsupported answer-key value/);
  assert.match(validationErrors.invalidResponse, /unsupported answer value/);
  assert.match(validationErrors.invalidScore, /other than 0 or 1/);
  assert.match(validationErrors.invalidException, /invalid question exception/);
  assert.match(validationErrors.invalidFeedbackStatus, /Feedback record 1 is invalid/);
  assert.match(validationErrors.invalidFeedbackQuestion, /outside the session range/);
  assert.match(validationErrors.invalidReviewQuestion, /invalid review question reference/);

  const failedImportSafety = await page.evaluate(payload => {
    const previous = AQPEnv.storage.getItem(_DRAFT_KEY);
    const corrupt = structuredClone(payload);
    corrupt.session.G.key[0] = "z";
    let validationMessage = "";
    try { importPortableSessionObject(corrupt); } catch (error) { validationMessage = error.message; }
    const afterValidationFailure = AQPEnv.storage.getItem(_DRAFT_KEY);

    const title = document.getElementById("exam-title");
    const savedTitle = title.value;
    title.value = "Unsaved active exam title";
    const active = G;
    const feedback = FB;
    const report = document.getElementById("mcq-report").firstElementChild;
    const render = renderMCQReport;
    let applyMessage = "";
    try {
      renderMCQReport = () => { throw new Error("synthetic report render failure"); };
      importPortableSessionObject(payload);
    } catch (error) {
      applyMessage = error.message;
    } finally {
      renderMCQReport = render;
    }
    const activePreserved = G === active && FB === feedback && title.value === "Unsaved active exam title"
      && document.getElementById("mcq-report").firstElementChild === report;
    title.value = savedTitle;
    return { validationMessage, applyMessage, activePreserved, previous, afterValidationFailure,
      afterApplyFailure: AQPEnv.storage.getItem(_DRAFT_KEY) };
  }, backup);
  assert.match(failedImportSafety.validationMessage, /unsupported answer-key value/);
  assert.match(failedImportSafety.applyMessage, /synthetic report render failure/);
  assert.ok(failedImportSafety.activePreserved, "restore must preserve the active exam, report and unsaved fields");
  assert.equal(failedImportSafety.afterValidationFailure, failedImportSafety.previous);
  assert.equal(failedImportSafety.afterApplyFailure, failedImportSafety.previous);

  const workflowUi = await page.evaluate(payload => {
    const older = { ...payload, app: { ...payload.app, build: "20260927-03" } };
    openSessionImportPreview(older, null);
    const importText = document.getElementById("session-import-preview").innerText;
    const importVisible = document.getElementById("session-import-modal").style.display === "flex";
    cancelSessionImport();
    openPrivacyPanel();
    const privacyText = document.getElementById("privacy-draft-details").innerText;
    closePrivacyPanel();
    goHome();
    const resumeEnabled = !document.getElementById("home-resume-action").disabled;
    const draftHeading = document.getElementById("session-history-content").innerText;
    goToResults();
    switchRoom("reports");
    return {
      importText, importVisible, privacyText, resumeEnabled, draftHeading,
      workflowVisible: document.getElementById("workflow-strip").style.display === "flex",
      exportCurrent: document.querySelector('[data-wf="export"]').classList.contains("wf-current"),
      analysisGroupVisible: document.getElementById("rp-section-session").style.display === "block",
      recoveryGroupVisible: document.getElementById("rp-section-recovery").style.display === "block",
    };
  }, backup);
  assert.equal(workflowUi.importVisible, true);
  assert.match(workflowUi.importText, /Different AQP build/);
  assert.match(workflowUi.importText, /Synthetic Exception Report Exam/);
  assert.match(workflowUi.importText, /40/);
  assert.match(workflowUi.importText, /de-identified responses/);
  assert.match(workflowUi.privacyText, /Synthetic Exception Report Exam/);
  assert.equal(workflowUi.resumeEnabled, true);
  assert.match(workflowUi.draftHeading, /Resume session/);
  assert.equal(workflowUi.workflowVisible, true);
  assert.equal(workflowUi.exportCurrent, true);
  assert.equal(workflowUi.analysisGroupVisible, true);
  assert.equal(workflowUi.recoveryGroupVisible, true);

  const docs = {
    mcq: await inspectDocx(page, mcqDocxPath),
    dif: await inspectDocx(page, difDocxPath),
    full: await inspectDocx(page, fullDocxPath),
    feedback: await inspectDocx(page, feedbackDocxPath),
    distractorFindings: await inspectDocx(page, distractorFindingsDocxPath),
    distractorFull: await inspectDocx(page, distractorFullDocxPath),
  };
  for (const [type, doc] of Object.entries(docs)) {
    assert.ok(doc.hasDocument, `${type} Word report must contain document.xml`);
    assert.ok(doc.hasContentTypes, `${type} Word report must contain [Content_Types].xml`);
    assert.ok(doc.hasStyles, `${type} Word report must contain required styles`);
    assert.equal(doc.tableGridCount, doc.tableCount, `${type} Word report must grid every table`);
  }
  for (const type of ["mcq", "full"]) {
    assert.ok(docs[type].tableGridCount > 0, `${type} Word report must contain table grids`);
  }
  assert.ok(
    docs.dif.tableGridCount > 0 || /No items with statistically significant DIF/.test(docs.dif.text),
    "DIF Word report must contain either a conformant results table or the explicit all-clear statement",
  );
  for (const type of ["mcq", "full"]) {
    assert.match(docs[type].text, /Golden credit decision/);
    assert.match(docs[type].text, /Golden delete decision/);
    assert.match(docs[type].text, /Golden alternate-key decision/);
  }
  assert.match(docs.dif.text, /DIF Analysis Report/);
  assert.match(docs.feedback.text, /Student Feedback Report/);
  assert.match(docs.distractorFindings.text, /Distractor Analysis Report/);
  assert.match(docs.distractorFindings.text, /About the options shown/);
  assert.doesNotMatch(docs.distractorFindings.text, /Compact all question appendix/);
  assert.equal(docs.distractorFindings.hasLandscape, false);
  assert.match(docs.distractorFull.text, /Compact all question appendix/);
  assert.equal(docs.distractorFull.hasLandscape, true);
  assert.ok(docs.distractorFull.sectionCount >= 2, "full distractor report must contain portrait and landscape sections");
  assert.ok(docs.distractorFull.repeatingHeaders >= 3, "full distractor report must repeat long-table headers");
  assert.equal(docs.distractorFull.hasAmberReviewFill, true);
  for (const type of ["distractorFindings", "distractorFull"]) {
    assert.equal(docs[type].hasAptosDisplayRuns, true, `${type} must use the MCQ report font family`);
    assert.equal(docs[type].hasGarnetHeadings, true, `${type} must use the approved garnet heading hierarchy`);
  }
  for (const item of chosen) {
    const text = item.category.isDif ? docs.dif.text : docs.mcq.text;
    assert.match(text, new RegExp(`(?:^|\\n|\\s)${item.number}(?:\\s|\\n)`), `Near Threshold Q${item.number} must appear in Word output`);
  }

  const expectedIncluded = reportState.included;
  // Portable backup must restore the same analysis independently of the
  // browser's autosaved draft.
  await page.evaluate(payload => {
    localStorage.clear();
    importPortableSessionObject(payload);
  }, backup);
  await page.waitForFunction(() => G._lastN === 40 && G.mcq?.length === 12 && FB.ready === true);
  const portableRestored = await page.evaluate(() => ({
    build: APP_BUILD,
    title: document.getElementById("exam-title").value,
    credit: G.mcq[1].excluded,
    deleted: G.mcq[2].excluded,
    altKeys: G.mcq[3].altKeys,
    included: Object.keys(_ntIncluded).map(Number).sort((a, b) => a - b),
    review: _reviewState[1],
    feedbackCount: FB.parsed.length,
    createdAtIsDate: ExamSession.createdAt instanceof Date,
    backupCardVisible: document.getElementById("rp-card-backup").style.display === "flex",
  }));
  assert.equal(portableRestored.title, "Synthetic Exception Report Exam");
  assert.equal(portableRestored.credit, "credit");
  assert.equal(portableRestored.deleted, "delete");
  assert.deepEqual(portableRestored.altKeys, ["B"]);
  assert.deepEqual(portableRestored.included, expectedIncluded);
  assert.equal(portableRestored.review, true);
  assert.ok(portableRestored.feedbackCount > 0);
  assert.equal(portableRestored.createdAtIsDate, true);
  assert.equal(portableRestored.backupCardVisible, true);

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.evaluate(() => resumeSession());
  await page.waitForFunction(() => G._lastN === 40 && G.mcq?.length === 12);
  const restored = await page.evaluate(() => ({
    credit: G.mcq[1].excluded,
    deleted: G.mcq[2].excluded,
    altKeys: G.mcq[3].altKeys,
    included: Object.keys(_ntIncluded).map(Number).sort((a, b) => a - b),
    mcqTables: [...document.querySelectorAll("#mcq-report table")].map(table =>
      [...table.rows].map(row => [...row.cells].map(cell => cell.innerText.trim()))),
    difTables: [...document.querySelectorAll("#dif-report table")].map(table =>
      [...table.rows].map(row => [...row.cells].map(cell => cell.innerText.trim()))),
  }));
  assert.equal(restored.credit, "credit");
  assert.equal(restored.deleted, "delete");
  assert.deepEqual(restored.altKeys, ["B"]);
  assert.deepEqual(restored.included, expectedIncluded);
  for (const item of chosen) {
    const tables = item.category.isDif ? restored.difTables : restored.mcqTables;
    assert.ok(tables.some(table => table.some(row => row[0] === String(item.number))), `restored report must retain Near Threshold Q${item.number}`);
  }

  // Both no-DIF modes must reach their ordinary report and download entry points.
  for (const stats of [false, true]) {
    const mode = await page.evaluate(enabled => {
      G_DIF_ENABLED = false;
      setStreamStatisticsEnabled(enabled);
      confirmParsePreview("qm");
      _runAnalysis();
      const chart = captureReportChart();
      if (enabled) setNewDistView("F");
      renderMCQReport(G._lastAvg, G._lastAlpha);
      const preview = document.getElementById("mcq-report-overview");
      const before = G._auditEvents.length;
      doExportReport("dif");
      doExportReport("full");
      openReportPreviewModal("combined");
      return {
        overview: preview.textContent,
        imageMatchesCompleteChart: document.getElementById("mcq-chart-img").src === chart.toDataURL("image/png"),
        dif: ["rp-card-dif", "rp-card-combined", "rp-btn-dif", "btn-dif-csv"].map(id => document.getElementById(id).style.display),
        blocked: G._auditEvents.length === before && document.getElementById("report-preview-modal").style.display === "none",
      };
    }, stats);
    assert.equal(mode.imageMatchesCompleteChart, true, "report chart should be independent of the interactive view");
    assert.ok(mode.dif.every(display => display === "none"));
    assert.equal(mode.blocked, true);
    if (stats) assert.match(mode.overview, /English \(n=20.*French \(n=20/);
    else {
      assert.match(mode.overview, /All students \(n=40\)/);
      assert.doesNotMatch(mode.overview, /English \(n=/);
    }
    const modeJson = JSON.parse(await fs.readFile(await saveDownload(page, () => exportSessionJSON(), ".json"), "utf8"));
    const modeCsv = parseCsv(await fs.readFile(await saveDownload(page, () => exportSessionRecord(), ".csv"), "utf8"));
    const modeWord = await inspectDocx(page, await saveDownload(page, () => doExportReport("mcq"), ".docx"));
    assert.equal(modeJson.dif.status, "not_requested");
    assert.ok(modeJson.questions.every(question => question.dif === null));
    assert.deepEqual(modeJson.audit.difSuppressions, []);
    assert.equal(modeJson.summary.enStudents, stats ? 20 : null);
    assert.equal(modeJson.summary.frStudents, stats ? 20 : null);
    assert.deepEqual(modeJson.scoreDistribution.overall, json.scoreDistribution.overall);
    if (stats) {
      assert.equal(modeJson.scoreDistribution.english.reduce((sum, count) => sum + count, 0), 20);
      assert.equal(modeJson.scoreDistribution.french.reduce((sum, count) => sum + count, 0), 20);
    } else {
      assert.equal(modeJson.scoreDistribution.english, null);
      assert.equal(modeJson.scoreDistribution.french, null);
    }
    const distributionLine = modeCsv.findIndex(row => row[0] === "SCORE DISTRIBUTION");
    assert.deepEqual(modeCsv[distributionLine + 1], stats ? ["Score band", "All students", "English", "French"] : ["Score band", "All students"]);
    assert.equal(modeCsv.slice(distributionLine + 2, distributionLine + 12).reduce((sum, band) => sum + Number(band[1]), 0), 40);
    assert.doesNotMatch(modeWord.text, /Differential Item Functioning/);
    const wordChart = modeWord.chartDescriptions.find(description => description.startsWith("Score distribution."));
    assert.ok(wordChart?.includes("All students: 40."));
    if (stats) assert.match(wordChart, /English: 20, average .*French: 20, average/);
    else assert.doesNotMatch(wordChart, /English:|French:/);
  }

  // Import two distinctly labelled exams into the same tab, without Start Over.
  const readBackup = async name => JSON.parse(await fs.readFile(path.join(projectRoot, "outputs", "aqp-edge-suite", name), "utf8"));
  const mcqOnly = await readBackup("Cedar-MCQ.aqp-backup.json");
  const fbOnly = await readBackup("Birch-Feedback.aqp-backup.json");
  for (const payload of [fbOnly, mcqOnly, fbOnly]) {
    const feedbackOnly = payload === fbOnly;
    await page.evaluate(data => {
      openSessionImportPreview(data, null);
      confirmSessionImport();
    }, payload);
    const snapshot = await page.evaluate(() => ({
      mcq: ExamSession.hasMcq,
      feedback: ExamSession.hasFeedback,
      title: document.getElementById("exam-title").value,
      mcqReport: document.getElementById("mcq-report").textContent,
      feedbackReport: document.getElementById("feedback-report").textContent,
      mcqCard: document.getElementById("rp-card-mcq").style.display,
      feedbackCard: document.getElementById("rp-card-feedback").style.display,
      record: buildAnalysisRecord(),
      stored: JSON.parse(AQPEnv.storage.getItem(_DRAFT_KEY))
    }));
    assert.equal(snapshot.title, payload.session.fields.examTitle);
    assert.equal(snapshot.mcq, !feedbackOnly);
    assert.equal(snapshot.feedback, feedbackOnly);
    assert.equal(snapshot.mcqCard, feedbackOnly ? "none" : "flex");
    assert.equal(snapshot.feedbackCard, feedbackOnly ? "flex" : "none");
    assert.equal(snapshot.record.questions.length, feedbackOnly ? 0 : 3);
    assert.equal(snapshot.record.feedback?.totalComments ?? 0, feedbackOnly ? 1 : 0);
    if (feedbackOnly) {
      assert.equal(snapshot.mcqReport, "");
      assert.match(snapshot.feedbackReport, /Birch question comment/);
    } else {
      assert.match(snapshot.mcqReport, /Synthetic MCQ exam Cedar/);
      assert.equal(snapshot.feedbackReport, "");
    }
    const nextBackup = JSON.parse(await fs.readFile(await saveDownload(page, () => exportPortableSession(), ".json"), "utf8"));
    for (const draft of [snapshot.stored, nextBackup.session]) {
      assert.equal(draft.G.students.length, feedbackOnly ? 0 : 6);
      assert.equal(draft.FB?.parsed.length ?? 0, feedbackOnly ? 1 : 0);
      assert.doesNotMatch(JSON.stringify(draft), feedbackOnly ? /Cedar/ : /Birch/);
    }
  }

  const quotaFailure = await page.evaluate(data => {
    const original = Storage.prototype.setItem;
    const saved = AQPEnv.storage.getItem(_DRAFT_KEY);
    const priorReport = document.getElementById("feedback-report").firstElementChild;
    let errorMessage = "";
    try {
      Storage.prototype.setItem = function(key, value) {
        if (key === AQPEnv.storageKey(_DRAFT_KEY)) throw new DOMException("Draft storage is full", "QuotaExceededError");
        return original.call(this, key, value);
      };
      importPortableSessionObject(data);
    } catch (error) {
      errorMessage = error.message;
    } finally {
      Storage.prototype.setItem = original;
    }
    return {
      errorMessage,
      draftPreserved: AQPEnv.storage.getItem(_DRAFT_KEY) === saved,
      reportPreserved: document.getElementById("feedback-report").firstElementChild === priorReport,
      title: document.getElementById("exam-title").value
    };
  }, mcqOnly);
  assert.match(quotaFailure.errorMessage, /Draft storage is full/);
  assert.ok(quotaFailure.draftPreserved && quotaFailure.reportPreserved);
  assert.equal(quotaFailure.title, fbOnly.session.fields.examTitle);

  // Exercise both parsers, then reopen the resulting exam and render the print source.
  const workbookData = await Promise.all(["golden_qm_results.xlsx", "golden_answer_key.xlsx"].map(
    file => fs.readFile(path.join(fixtureDir, file), "base64")
  ));
  await page.evaluate(async ([resultsFile, keyFile]) => {
    const marker = `<b data-aqp-literal>O'Neil &amp; "Équipe"</b>`;
    function checkText(id, ...values) {
      const el = document.getElementById(id);
      if (!el || el.querySelector("[data-aqp-literal]") || !values.every(value => el.textContent.includes(value))) {
        throw new Error("Imported text did not round-trip literally in " + id);
      }
    }
    function rows(base64) {
      const workbook = XLSX.read(base64, {type:"base64"});
      return XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], {header:1, defval:""});
    }
    resetAll();
    G_SOURCE = "scantron";
    parseScantronResults("E\tMASTER\tAnswer Key\t\t1\t2\nE\tID " + marker + "\tName " + marker + "\t\t1\t2");
    for (const id of ["sc-students-preview", "sc-students-all"]) checkText(id, "ID " + marker, "Name " + marker);

    resetAll();
    G_SOURCE = "qm";
    G_ANALYSIS_TYPE = "mcq";
    G_DIF_ENABLED = true;
    document.getElementById("eng-code").value = "E";
    document.getElementById("fre-code").value = "F";
    const results = rows(resultsFile);
    const header = results.findIndex(row => row.includes("Special 5"));
    for (const [column, label] of [["Special 5","ID"], ["Special 2","Last"], ["Special 1","First"]]) {
      results[header + 1][results[header].indexOf(column)] = label + " " + marker;
    }
    parseResults(null, results, false);
    parseKey(null, rows(keyFile), false);
    for (const id of ["qm-students-preview", "qm-students-all"]) checkText(id, "ID " + marker, "Last " + marker, "First " + marker);

    document.getElementById("exam-title").value = "Exam " + marker;
    document.getElementById("coordinator-name").value = "Coordinator " + marker;
    confirmParsePreview("qm");
    _runAnalysis();
    const draft = buildSessionDraftState();
    draft.G.elentraIds[0] = "Item " + marker;
    draft.G.exclusions[0] = {disposition:"credit", reason:"Reason " + marker, altKeys:[]};
    importPortableSessionObject({fileType:SESSION_BACKUP_FILE_TYPE, schemaVersion:1, session:draft});
    renderSessionHistory(draft);
    checkText("session-history-content", "Exam " + marker);
    for (const id of ["mcq-report", "full-report", "dif-report"]) checkText(id, "Exam " + marker, "Coordinator " + marker);
    checkText("mcq-report", "Item " + marker, "Reason " + marker);
    const originalOpen = window.open;
    let timeout;
    const printed = new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("Print window received no report")), 5000);
      window.open = () => ({document: {write: resolve, close() {}}, closed: true});
    });
    try {
      exportReportPDF("mcq");
      const printedDocument = new DOMParser().parseFromString(await printed, "text/html");
      if (!printedDocument.title.startsWith("DEV_AQP — ")) {
        throw new Error("Development print-window title must identify PDF downloads");
      }
      const printBody = printedDocument.body;
      if (printBody.querySelector("[data-aqp-literal]") || !printBody.textContent.includes("Exam " + marker)) {
        throw new Error("Printed report did not preserve the literal exam title");
      }
    } finally {
      clearTimeout(timeout);
      window.open = originalOpen;
    }
  }, workbookData);

  assert.deepEqual(externalRequests, [], "AQP attempted an external request");
  assert.deepEqual(blockedResources, [], "CSP blocked an application resource");
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(alerts, []);
  console.log(`PASS: exceptions, Near Threshold persistence, portable session round-trip, HTML previews, CSV, JSON, Word reports, and all three analysis modes validated.`);
  console.log(`Generated report files: ${outputDir}`);
} finally {
  if (browser) await browser.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
}
