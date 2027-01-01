import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const goldenDir = path.join(projectRoot, "outputs", "aqp-golden-suite");
const malformedDir = path.join(projectRoot, "outputs", "aqp-malformed-suite");
const baseResults = path.join(goldenDir, "golden_qm_results.xlsx");
const baseKey = path.join(goldenDir, "golden_answer_key.xlsx");
const baseFeedback = path.join(goldenDir, "golden_feedback.xlsx");
const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "aqp-upload-validation-"));

const mime = { ".html": "text/html", ".js": "text/javascript", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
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
    res.writeHead(404); res.end("Not found");
  }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();

let browser;
const browserErrors = [];
try {
  browser = await chromium.launch({ headless: true, channel: "chrome" });

  async function newPage() {
    const page = await browser.newPage();
    page.on("pageerror", error => browserErrors.push(error.message));
    page.on("console", msg => { if (msg.type() === "error") browserErrors.push(msg.text()); });
    await page.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: "domcontentloaded" });
    await page.evaluate(() => {
      localStorage.clear();
      G_ANALYSIS_TYPE = "mcq";
      G_SOURCE = "qm";
      G_DIF_ENABLED = true;
      document.getElementById("eng-code").value = "E";
      document.getElementById("fre-code").value = "F";
    });
    return page;
  }

  async function upload(page, selector, filename) {
    await page.setInputFiles(selector, filename);
    await page.waitForTimeout(60);
  }

  async function state(page) {
    return page.evaluate(() => ({
      nQ: G.nQ,
      students: G.students ? G.students.length : 0,
      keyCount: G.key ? G.key.length : 0,
      blockers: qmUploadBlockers(),
      warnings: qmUploadWarnings(),
      confirmed: G_MCQ_CONFIRMED,
      confirmDisabled: !!(document.getElementById("qm-confirm-data") || {}).disabled,
      runDisabled: !!(document.getElementById("btn-run") || {}).disabled,
      mainFeedback: (document.getElementById("feedback-main") || {}).innerText || "",
      keyFeedback: (document.getElementById("feedback-key") || {}).innerText || "",
      preview: (document.getElementById("qm-preview") || {}).innerText || "",
    }));
  }

  async function loadPair(resultsFile, keyFile) {
    const page = await newPage();
    await upload(page, "#fi-main", resultsFile);
    if (keyFile) await upload(page, "#fi-key", keyFile);
    return page;
  }

  async function openMcqUploadStep(page) {
    await page.evaluate(() => {
      goToSetup();
      switchSetupTab("mcq");
      wizardGoTo(4);
    });
    await page.locator("#wizard-p4").waitFor({ state: "visible" });
  }

  async function assertStartOverClearsDiagnostics(page, sectionCount) {
    const dialog = page.getByRole("dialog", { name: "Upload Diagnostics" });
    const body = dialog.locator("#diag-modal-body");
    await page.keyboard.press("Escape");
    assert.equal(await dialog.isHidden(), true);
    await page.locator("#topbar-setup-nav").getByRole("button", { name: "Start Over" }).click();
    await page.getByRole("dialog", { name: "Start a new analysis?" }).getByRole("button", { name: "Confirm" }).click();
    assert.equal(await page.locator("#diag-modal-body").textContent(), "", "reset must remove the previously rendered diagnostics");

    await page.locator("#btn-menu-topbar").click();
    await page.getByRole("menuitem", { name: "Upload Diagnostics" }).click();
    assert.equal(await dialog.isVisible(), true);
    assert.equal(await body.locator(".diag-file[data-status='none']").count(), sectionCount);
    assert.equal(await body.locator(".diag-filename, .diag-findings").count(), 0);
    assert.doesNotMatch(await body.innerText(), /Q\d+: [A-E]|S001|duplicate student ID/i);
  }

  // Baseline acceptance protects against an over-strict validation gate.
  {
    const page = await loadPair(baseResults, baseKey);
    const buildMetadata = await page.evaluate(() => ({
      appVersion: APP_VERSION,
      build: APP_BUILD,
      faqVersion: APP_FAQ_VERSION,
      faqDate: APP_FAQ_DATE,
      releaseDate: APP_RN_DATE,
      latestReleaseBuild: RELEASE_NOTES[0].builds[0].build,
      latestReleaseDate: RELEASE_NOTES[0].builds[0].date,
      faqText: document.getElementById("faq-overlay").innerText,
    }));
    assert.equal(buildMetadata.appVersion, "1.0.0-beta.1");
    assert.equal(buildMetadata.build, "20261128-02");
    assert.equal(buildMetadata.faqVersion, "1.0.0-beta.1");
    assert.equal(buildMetadata.faqDate, "November 28, 2026");
    assert.equal(buildMetadata.releaseDate, "November 28, 2026");
    assert.equal(buildMetadata.latestReleaseBuild, buildMetadata.build);
    assert.equal(buildMetadata.latestReleaseDate, buildMetadata.releaseDate);
    assert.match(buildMetadata.faqText, /Blocking errors/i);
    assert.match(buildMetadata.faqText, /Can I continue when my QuestionMark files are missing Elentra IDs\?/i);
    assert.match(buildMetadata.faqText, /informational note and you can continue/i);
    assert.match(buildMetadata.faqText, /expires after 30 days/i);
    assert.match(buildMetadata.faqText, /Review Queue decisions are saved/i);
    assert.match(buildMetadata.faqText, /Privacy & local data/i);
    assert.match(buildMetadata.faqText, /preview.*source build/i);
    let actual = await state(page);
    assert.deepEqual(actual.blockers, []);
    assert.deepEqual(actual.warnings, []);
    assert.equal(actual.confirmDisabled, false);
    const reconciliation = await page.evaluate(() => ({
      snapshot: analysisReconciliationSnapshot("qm"),
      heading: document.getElementById("analysis-reconciliation-title")?.textContent,
      button: document.getElementById("qm-confirm-data")?.textContent.trim(),
      regionVisible: !!document.getElementById("analysis-reconciliation"),
      scoreKpiPresent: !!document.getElementById("recon-score-check"),
      scoreWarningPresent: !!document.getElementById("recon-score-warning"),
      action: document.getElementById("recon-status")?.textContent,
      questions: document.getElementById("recon-detected")?.textContent,
      previewCollapsed: document.getElementById("qm-preview-data")?.hidden,
      detailExpanded: document.querySelector(".validation-summary details")?.open,
    }));
    assert.equal(reconciliation.regionVisible, true);
    assert.equal(reconciliation.heading, "Validate uploaded data");
    assert.match(reconciliation.button, /Confirm and continue/i);
    assert.equal(reconciliation.scoreKpiPresent, false);
    assert.equal(reconciliation.scoreWarningPresent, false);
    assert.match(reconciliation.action, /No action required\. Ready to confirm/i);
    assert.match(reconciliation.questions, /14 detected → 12 scored.*1 disclosure and 1 unscored excluded/i);
    assert.equal(reconciliation.previewCollapsed, true);
    assert.equal(reconciliation.detailExpanded, false);
    assert.deepEqual(reconciliation.snapshot, {
      source: "qm",
      students: 40,
      questionsDetected: 14,
      scoredQuestions: 12,
      disclosureExcluded: 1,
      unscoredExcluded: 1,
      keyEntries: 12,
      keyMatched: true,
      effectiveDenominator: 12,
      activeExceptions: 0,
      missingResponses: 0,
      scoreCompared: 480,
      scoreMismatches: 0,
      nEN: 20,
      nFR: 20,
      unmatchedStreams: 0,
      blockers: [],
      warnings: [],
      reviewSignals: 0,
    });
    const discrepancyUi = await page.evaluate(() => {
      const original = G.students[0].qmScores[0];
      G.students[0].qmScores[0] = original ? 0 : 1;
      updateQMPreview();
      const result = {
        scoreKpiPresent: !!document.getElementById("recon-score-check"),
        warning: document.getElementById("recon-score-warning")?.innerText || "",
        status: document.getElementById("recon-status")?.textContent,
        confirmDisabled: document.getElementById("qm-confirm-data").disabled,
      };
      G.students[0].qmScores[0] = original;
      updateQMPreview();
      return result;
    });
    assert.equal(discrepancyUi.scoreKpiPresent, false);
    assert.match(discrepancyUi.warning, /Score discrepancy found/i);
    assert.match(discrepancyUi.warning, /1 of 480/i);
    assert.match(discrepancyUi.status, /Ready to confirm\. Optional review available/i);
    assert.equal(discrepancyUi.confirmDisabled, false);
    await page.evaluate(() => confirmParsePreview("qm"));
    actual = await state(page);
    assert.equal(actual.confirmed, true);
    assert.equal(actual.runDisabled, false);
    const confirmation = await page.evaluate(() => G._reconciliationConfirmation);
    assert.equal(confirmation.source, "qm");
    assert.equal(confirmation.snapshot.questionsDetected, 14);
    assert.equal(confirmation.snapshot.scoredQuestions, 12);
    assert.match(confirmation.confirmedAt, /^\d{4}-\d{2}-\d{2}T/);
    await page.close();
  }

  // Missing Elentra IDs show as information on the loaded files, and the
  // detailed note is readable above the raw diagnostic text in a dark viewport.
  {
    const page = await loadPair(baseResults, baseKey);
    await page.locator("#sp-auth-continue").click();
    await page.locator("#splash-screen").waitFor({ state: "hidden" });
    await page.setViewportSize({ width: 620, height: 520 });
    await openMcqUploadStep(page);
    await page.evaluate(async () => {
      document.documentElement.dataset.appearance = "dark";

      const rowsWithoutIds = async id => {
        const file = document.getElementById(id).files[0];
        const workbook = XLSX.read(await file.arrayBuffer());
        const rows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, defval: "" });
        rows[1] = rows[1].map(cell => typeof cell === "string" ? cell.replace(/(?:Question\s+)?ID:\s*\d+(?:\/\d+)?/gi, "") : cell);
        return rows;
      };
      parseResults(null, await rowsWithoutIds("fi-main"), false);
      parseKey(null, await rowsWithoutIds("fi-key"), false);
    });
    const imported = await state(page);
    assert.equal(imported.confirmDisabled, false);
    assert.deepEqual(imported.blockers, []);
    assert.deepEqual(imported.warnings, []);
    assert.match(await page.locator("#recon-status").innerText(), /No action required\. Ready to confirm\./i);
    for (const id of ["main", "key"]) {
      const notice = page.locator(`#feedback-${id}`);
      assert.equal(await notice.isVisible(), true);
      assert.match(await notice.getAttribute("class"), /upload-feedback-info/);
      assert.match(await notice.innerText(), /Elentra IDs and versions weren’t found for 12 questions.*You can continue with this file/is);
    }
    assert.equal(await page.locator("#results-card-collapsed").isVisible(), true);
    assert.equal(await page.locator("#key-card-collapsed").isVisible(), true);

    const resultDetails = page.locator("#feedback-main .upload-details-link");
    const keyDetails = page.locator("#feedback-key .upload-details-link");
    await resultDetails.focus();
    await resultDetails.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Upload Diagnostics" });
    const body = dialog.locator("#diag-modal-body");
    const results = dialog.locator("#diag-section-feedback-main");
    const key = dialog.locator("#diag-section-feedback-key");
    assert.match(await results.locator(".diag-findings").innerText(), /Information.*Elentra IDs and versions weren’t found for 12 questions/is);
    assert.match(await key.locator(".diag-findings").innerText(), /Information.*Elentra IDs and versions weren’t found for 12 questions/is);
    assert.match(await key.locator(".diag-findings summary").innerText(), /Affected locations \(12\)/);
    const layout = await body.evaluate(el => {
      const details = el.querySelector(".diag-file-details");
      const header = el.querySelector(".diag-file-header");
      const theme = document.createElement("span");
      theme.style.color = "var(--c-primary)";
      theme.style.backgroundColor = "var(--s-easy-bg)";
      el.append(theme);
      const measured = {
        overflow: el.scrollHeight > el.clientHeight,
        fullCards: [...el.querySelectorAll(".diag-file")].every(card => card.scrollHeight === card.clientHeight),
        bodyInk: getComputedStyle(details).color === getComputedStyle(theme).color,
        headerTint: getComputedStyle(header).backgroundColor === getComputedStyle(theme).backgroundColor,
        bodyFocused: document.activeElement === el,
      };
      theme.remove();
      return measured;
    });
    assert.deepEqual(layout, { overflow: true, fullCards: true, bodyInk: true, headerTint: true, bodyFocused: true });
    await body.press("End");
    await page.waitForFunction(() => {
      const el = document.getElementById("diag-modal-body");
      return el.scrollTop > 0 && el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
    });
    assert.match(await key.locator(".diag-file-details").innerText(), /Q12: [A-E]/);
    await body.press("Escape");
    assert.equal(await dialog.isHidden(), true);
    assert.equal(await resultDetails.evaluate(el => document.activeElement === el), true);
    await keyDetails.click();
    assert.ok(await body.evaluate(el => el.scrollTop > 0), "the key shortcut must jump to the key inside the modal");
    assert.equal(await body.locator(".diag-filename").count(), 2);
    await assertStartOverClearsDiagnostics(page, 2);
    await page.close();
  }

  const structuralFailures = [
    ["malformed_too_short.xlsx", "empty or too short"],
    ["malformed_no_question_columns.xlsx", "Could not find question columns"],
    ["malformed_no_students.xlsx", "No student data rows found"],
  ];
  for (const [file, message] of structuralFailures) {
    const page = await loadPair(path.join(malformedDir, file), null);
    const actual = await state(page);
    assert.equal(actual.students, 0, file);
    assert.equal(actual.confirmed, false, file);
    assert.equal(actual.runDisabled, true, file);
    assert.match(actual.mainFeedback, new RegExp(message, "i"), file);
    await page.close();
  }

  const blockedResults = [
    ["results_duplicate_student_id.xlsx", /Duplicate student ID/i],
    ["results_blank_student_id.xlsx", /blank student ID/i],
    ["results_duplicate_question_number.xlsx", /Duplicate question number/i],
    ["results_mixed_unscored.xlsx", /mixes scored and Unscored/i],
    ["results_invalid_outcome.xlsx", /Unrecognised response value/i],
    ["results_invalid_numbered_outcome.xlsx", /Unrecognised response value/i],
    ["results_missing_outcome_header.xlsx", /missing its matching Score or Outcome header/i],
    ["results_invalid_question_version.xlsx", /version must be a positive number/i],
  ];
  for (const [file, pattern] of blockedResults) {
    const page = await loadPair(path.join(malformedDir, file), baseKey);
    let actual = await state(page);
    assert.ok(actual.blockers.some(message => pattern.test(message)), `${file}: ${actual.blockers.join(" | ")}`);
    assert.equal(actual.confirmDisabled, true, file);
    assert.equal(actual.runDisabled, true, file);
    assert.match(actual.preview, /Must fix before analysis/i, file);
    await page.evaluate(() => confirmParsePreview("qm"));
    actual = await state(page);
    assert.equal(actual.confirmed, false, file);
    await page.close();
  }

  // Multiple strongly labelled disclosure/consent items require review rather
  // than silently excluding anything beyond the confirmed first question.
  {
    const page = await loadPair(path.join(malformedDir, "results_multiple_disclosures.xlsx"), null);
    const actual = await state(page);
    assert.deepEqual(actual.blockers, []);
    assert.ok(actual.warnings.some(message => /Multiple possible Disclosure or consent items/i.test(message)));
    assert.match(await page.locator("#feedback-main").getAttribute("class"), /upload-feedback-warn/);
    assert.match(actual.mainFeedback, /possible disclosure or consent items.*You can continue with this file/is);
    assert.equal(actual.confirmDisabled, false);
    await page.close();
  }

  // Stream mapping is mandatory for QuestionMark DIF and for descriptive stream statistics.
  {
    const page = await loadPair(path.join(malformedDir, "results_unknown_stream.xlsx"), baseKey);
    const actual = await state(page);
    assert.deepEqual(actual.blockers, []);
    assert.equal(actual.confirmDisabled, true);
    assert.equal(actual.runDisabled, true);
    assert.match(actual.preview, /Assign 1 student to a language stream/i);
    assert.equal(await page.evaluate(() => confirmParsePreview("qm")), false);

    const results = await page.evaluate(() => {
      const stats = document.getElementById("stream-stats-enabled");
      const statsHelp = document.getElementById("stream-stats-help");
      const codesRow = document.getElementById("language-stream-codes-row");
      const difOn = { checked: stats.checked, disabled: stats.disabled, help: statsHelp.textContent, codesVisible: getComputedStyle(codesRow).display !== "none" };
      toggleDIF();
      const difOff = { checked: stats.checked, disabled: stats.disabled, help: statsHelp.textContent, codesVisible: getComputedStyle(codesRow).display !== "none" };
      confirmParsePreview("qm");
      _runAnalysis();
      const overall = { students: G._lastN, dist: G._distE.length + G._distF.length, dif: G.dif.length };
      setStreamStatisticsEnabled(true);
      const codesVisibleWithStats = getComputedStyle(codesRow).display !== "none";
      const becameBlocked = document.getElementById("qm-confirm-data").disabled && document.getElementById("btn-run").disabled;
      openUnmatchedModal();
      const assignment = document.querySelector("#unmatched-rows select");
      const idx = Number(assignment.dataset.index);
      const sourceCode = G.students[idx].stream;
      assignment.value = "EN";
      applyUnmatchedCorrections();
      const stayedInValidation = !G_MCQ_CONFIRMED && document.getElementById("btn-run").disabled;
      const savedAssignment = document.getElementById("stream-assignment-status");
      const assignmentStatus = { text: savedAssignment.firstElementChild.textContent, tone: savedAssignment.dataset.tone };
      confirmParsePreview("qm");
      _runAnalysis();
      return {
        overall, becameBlocked, stayedInValidation, difOn, difOff, codesVisibleWithStats, assignmentStatus,
        sourceCodePreserved: G.students[idx].stream === sourceCode,
        assigned: G.students[idx].streamAssignment,
        languageCounts: [G._lastNE, G._lastNF], dif: G.dif.length,
        difReportDisplay: getComputedStyle(document.getElementById("rp-btn-dif")).display,
      };
    });
    assert.deepEqual(results, {
      overall: { students: 40, dist: 40, dif: 0 },
      difOn: { checked: true, disabled: true, help: "DIF includes student counts, averages, and score distributions by language.", codesVisible: true },
      difOff: { checked: false, disabled: false, help: "Show student counts, averages, and score distributions by language.", codesVisible: false },
      codesVisibleWithStats: true,
      assignmentStatus: { text: "Manual assignments saved. All students are assigned to a language stream.", tone: "ready" },
      becameBlocked: true, stayedInValidation: true, sourceCodePreserved: true, assigned: "EN",
      languageCounts: [20, 20], dif: 0, difReportDisplay: "none",
    });
    await page.close();
  }

  // 349 students × 36 non-A answers reproduced 12,564 differences when the
  // misplaced scores were silently interpreted as option A. Q1 is disclosure.
  {
    function exportCsv(results) {
      const rows = [["Export", "", "", ""], ["Wording", "", "", ""],
        ["Special 4", "Special 5", "Special 2", "Special 1"]];
      for (let q = 1; q <= 50; q++) {
        rows[0].push("Question " + q, "");
        rows[1].push(q === 1 ? "Academic integrity disclosure" : "Item " + q + " Elentra ID: " + (4450 + q) + "/1", "");
        rows[2].push("Score", "Outcome");
      }
      for (let i = 0; i < (results ? 349 : 1); i++) {
        const row = [i % 2 ? "E" : "F", "S" + i, "Name", "Test", 1, "1_0 Agree"];
        for (let q = 2; q <= 50; q++) row.push(1, q <= 37 ? 2 : 1);
        rows.push(row);
      }
      return rows.map(row => row.join(",")).join("\n");
    }
    const page = await newPage();
    await page.locator("#sp-auth-continue").click();
    await page.locator("#splash-screen").waitFor({ state: "hidden" });
    await openMcqUploadStep(page);
    const results = exportCsv(true);
    const numeric = exportCsv(false);
    const repeated = numeric.replace("ID: 4500/1", "ID: ID 4500/1");
    const swapped = numeric.replace(/,1,([12])(?=,|$)/g, ",$1_0 Answer,1");
    const card = page.locator("#key-card-collapsed");
    const reminder = "Make sure the results file is from the same exam and version as this answer key.";
    async function select(name, csv, selector = "#fi-key") {
      await page.setInputFiles(selector, { name, mimeType: "text/csv", buffer: Buffer.from(csv) });
      await page.waitForFunction(name => Object.values(_dbgStore).some(entry => entry.filename === name), name);
    }
    await select("results.csv", results, "#fi-main");
    await select("numeric.csv", numeric);
    assert.ok(await card.isVisible());
    assert.ok((await card.innerText()).includes(reminder));
    assert.deepEqual(await page.evaluate(() => G.key.slice(0, 2)), ["b", "b"]);
    assert.equal(await page.evaluate(() => analysisReconciliationSnapshot("qm").scoreMismatches), 0);
    await page.locator("#qm-confirm-data").click();
    assert.equal((await state(page)).confirmed, true);

    await select("swapped.csv", swapped);
    const rejected = await state(page);
    assert.match(rejected.keyFeedback, /swapped\.csv.*export Q2.*Score \(column 7\).*Outcome \(column 8\).*fresh/i);
    assert.equal(rejected.confirmed, false);
    assert.equal(rejected.confirmDisabled, true);
    assert.equal(rejected.runDisabled, true);
    assert.equal(await card.isVisible(), false);
    assert.equal(await page.evaluate(() => analysisReconciliationSnapshot("qm").scoreCompared), 0);

    await select("repeated.csv", repeated);
    assert.ok((await card.innerText()).includes(reminder));
    assert.match((await state(page)).keyFeedback, /repeated\.csv.*export Q50 \(exam Q49\).*Elentra ID: ID 4500\/1.*as 4500\/1/);
    assert.equal((await state(page)).confirmDisabled, false);
    for (const [name, csv] of [
      ["conflict.csv", repeated.replace("ID 4500", "ID 9000")],
      ["ambiguous.csv", repeated.replace("4499/1", "4500/1")],
      ["wording.csv", repeated.replace("Item 50", "Different wording")],
    ]) {
      await select(name, csv);
      const blocked = await state(page);
      assert.match(blocked.keyFeedback, /could not verify.*upload matching exports/i);
      assert.equal(blocked.confirmDisabled, true);
      assert.equal(await card.isVisible(), false);
    }
    await select("corrected.csv", numeric);
    assert.deepEqual((await state(page)).warnings, []);
    assert.ok((await card.innerText()).includes(reminder));
    await select("repeated-results.csv", results.replace("ID: 4500/1", "ID: ID 4500/1"), "#fi-main");
    assert.match((await state(page)).keyFeedback, /repeated-results\.csv.*export Q50.*exam Q49/);
    assert.equal(await page.evaluate(() => G.elentraIds[48]), "4500/1");
    assert.equal((await state(page)).confirmDisabled, false);
    await page.close();
  }

  const blockedKeys = [
    ["key_count_mismatch.xlsx", /Question count mismatch/i],
    ["key_blank_answer.xlsx", /Missing or unsupported answer key value/i],
    ["key_invalid_answer.xlsx", /Missing or unsupported answer key value/i],
    ["key_missing_outcome_header.xlsx", /missing its matching Score or Outcome header/i],
    ["key_crossfile_mismatch.xlsx", /Question ID\/version differs|Question wording differs/i],
  ];
  for (const [file, pattern] of blockedKeys) {
    const page = await loadPair(baseResults, path.join(malformedDir, file));
    let actual = await state(page);
    assert.ok(actual.blockers.some(message => pattern.test(message)), `${file}: ${actual.blockers.join(" | ")}`);
    assert.match(await page.locator("#feedback-key").getAttribute("class"), /upload-feedback-err/, file);
    if (file === "key_blank_answer.xlsx") {
      assert.match(actual.keyFeedback, /missing or unsupported answer key value.*Correct the upload before continuing/is);
    }
    assert.equal(actual.confirmDisabled, true, file);
    assert.equal(actual.runDisabled, true, file);
    await page.evaluate(() => confirmParsePreview("qm"));
    actual = await state(page);
    assert.equal(actual.confirmed, false, file);
    await page.close();
  }

  // Re-uploading a bad file must clear previously confirmed data rather than
  // leave an old valid analysis path active.
  {
    const page = await loadPair(baseResults, baseKey);
    await page.evaluate(() => confirmParsePreview("qm"));
    await upload(page, "#fi-main", path.join(malformedDir, "malformed_too_short.xlsx"));
    const actual = await state(page);
    assert.equal(actual.nQ, 0);
    assert.equal(actual.students, 0);
    assert.equal(actual.confirmed, false);
    assert.equal(actual.runDisabled, true);
    await page.close();
  }

  // Replacing a valid results file while retaining the loaded key must rerun
  // cross-file reconciliation and require a fresh confirmation.
  {
    const page = await loadPair(baseResults, baseKey);
    await page.evaluate(() => confirmParsePreview("qm"));
    await page.evaluate(() => returnToUploadFiles("qm"));
    await upload(page, "#fi-main", baseResults);
    const actual = await state(page);
    const reconciliation = await page.evaluate(() => analysisReconciliationSnapshot("qm"));
    assert.equal(actual.confirmed, false);
    assert.equal(actual.confirmDisabled, false);
    assert.equal(actual.runDisabled, true);
    assert.equal(reconciliation.keyMatched, true);
    assert.equal(reconciliation.questionsDetected, 14);
    await page.close();
  }

  // Check workbook uploads with an ordinary Q1, a footer-like surname, and
  // a middle item marked Unscored in both source files.
  {
    const page = await loadPair(baseResults, baseKey);
    const [results, key] = await Promise.all([fs.readFile(baseResults), fs.readFile(baseKey)]);
    const variants = await page.evaluate(({results, key}) => {
      function edit(bytes, change) {
        const workbook = XLSX.read(new Uint8Array(bytes), {type: "array"});
        const name = workbook.SheetNames[0];
        const rows = XLSX.utils.sheet_to_json(workbook.Sheets[name], {header: 1, defval: ""});
        change(rows);
        workbook.Sheets[name] = XLSX.utils.aoa_to_sheet(rows);
        return Array.from(new Uint8Array(XLSX.write(workbook, {bookType: "xlsx", type: "array"})));
      }
      function retainQ1(rows) {
        rows[1][7] = "Which option best describes a non-disclosure agreement?";
        rows.slice(3).filter(row => row[1]).forEach(row => {row[8] = "1_0 Option A";});
      }
      function markMiddleUnscored(rows) {
        rows.slice(3).filter(row => row[1]).forEach(row => {row[13] = ""; row[14] = "Unscored";});
      }
      return {
        ordinaryResults: edit(results, rows => {retainQ1(rows); rows[3][2] = "Sum"; rows.push(["Total", "", "", "", 120]);}),
        ordinaryKey: edit(key, retainQ1),
        unscoredResults: edit(results, markMiddleUnscored),
        unscoredKey: edit(key, markMiddleUnscored),
      };
    }, {results: [...results], key: [...key]});
    async function uploadVariant(selector, name) {
      await page.setInputFiles(selector, {name: name + ".xlsx", mimeType: mime[".xlsx"], buffer: Buffer.from(variants[name])});
      await page.waitForFunction(({selector, name}) => {
        const id = selector === "#fi-main" ? "feedback-main" : "feedback-key";
        return document.querySelector(selector).files[0]?.name === name + ".xlsx" &&
          (id === "feedback-main" ? G._qmResultsMeta : G._qmKeyMeta) !== null;
      }, {selector, name});
    }

    await uploadVariant("#fi-main", "ordinaryResults");
    await uploadVariant("#fi-key", "ordinaryKey");
    assert.deepEqual(await page.evaluate(() => ({
      disclosure: G._hasDisclosure,
      count: G.nQ,
      students: G.students.length,
      firstName: G.students[0].last,
      blockers: qmUploadBlockers(),
    })), {disclosure: false, count: 13, students: 40, firstName: "Sum", blockers: []});

    await uploadVariant("#fi-main", "unscoredResults");
    assert.ok((await state(page)).blockers.some(message => /Question count mismatch/.test(message)));
    for (let attempt = 0; attempt < 2; attempt++) {
      await uploadVariant("#fi-key", "unscoredKey");
      const current = await page.evaluate(() => ({
        labels: G.qLabels,
        ids: G.elentraIds,
        answerCount: G.students[0].outcomes.length,
        scoreCount: G.students[0].qmScores.length,
        keys: G.key.length,
        blockers: qmUploadBlockers(),
      }));
      assert.deepEqual(current.labels, Array.from({length: 12}, (_, i) => "Question " + (i + 2)).filter(label => label !== "Question 4"));
      assert.deepEqual(current.ids, Array.from({length: 12}, (_, i) => "900" + String(i + 2).padStart(3, "0") + "/" + (i + 1)).filter(id => id !== "900004/3"));
      assert.equal(current.answerCount, 11);
      assert.equal(current.scoreCount, 11);
      assert.equal(current.keys, 11);
      assert.deepEqual(current.blockers, []);
    }
    await upload(page, "#fi-key", baseKey);
    assert.equal((await state(page)).nQ, 11);
    assert.ok((await state(page)).blockers.some(message => /Question count mismatch/.test(message)));
    await upload(page, "#fi-main", baseResults);
    assert.deepEqual((await state(page)).blockers, []);
    await page.close();
  }

  // Disclosure classification must drive validation, grades, and all report inputs.
  {
    const page = await loadPair(baseResults, baseKey);
    const [results, key] = await Promise.all([fs.readFile(baseResults), fs.readFile(baseKey)]);
    const variants = await page.evaluate(([results, key]) => {
      function workbook(bytes, wording, scoreLast, q1Outcome) {
        const wb = XLSX.read(new Uint8Array(bytes), {type:"array"});
        const name = wb.SheetNames[0];
        const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], {header:1, defval:""});
        rows[1][7] = wording + " Question ID: 990001/1";
        if (q1Outcome) rows.slice(3).filter(row => row[1]).forEach(row => { row[8] = q1Outcome; });
        if (scoreLast) {
          rows[1][33] = "A scored final question. Question ID: 990014/1";
          rows.slice(3).filter(row => row[1]).forEach(row => { row[33] = 1; row[34] = "1_0 Option A"; });
        }
        wb.Sheets[name] = XLSX.utils.aoa_to_sheet(rows);
        return Array.from(new Uint8Array(XLSX.write(wb, {type:"array", bookType:"xlsx"})));
      }
      const explicit = "Please read and accept this Non-Disclosure Agreement.";
      const french = "<p>EXAMEN · PARTIE A · MED 1000</p><h2>ACCORD DE NON-DILVULGATION</h2>";
      const english = "EXAM · PART A · MED 1000\nNON-DISCLOSURE AGREEMENT";
      const ambiguous = "Veuillez confirmer ces consignes.";
      return { explicitResults:workbook(results,explicit), explicitKey:workbook(key,explicit),
        frenchResults:workbook(results,french,false,"1_0 J’accepte"),
        frenchKey:workbook(key,french.replace("DILVULGATION","DIVULGATION"),false,"1_0 J’accepte"),
        englishResults:workbook(results,english), englishKey:workbook(key,english),
        ambiguousResults:workbook(results,ambiguous,false,"1_0 J’accepte"),
        ambiguousKey:workbook(key,ambiguous,false,"1_0 J’accepte"),
        scoredResults:workbook(results,explicit,true), scoredKey:workbook(key,explicit,true) };
    }, [[...results], [...key]]);
    async function uploadDisclosure(selector, kind, variant) {
      await page.setInputFiles(selector, {name:variant+".xlsx", mimeType:mime[".xlsx"], buffer:Buffer.from(variants[variant])});
      await page.waitForFunction(({kind, variant}) => G._sourceFiles[kind]?.name === variant+".xlsx", {kind, variant});
    }
    const uploadResults = variant => uploadDisclosure("#fi-main", "results", variant);
    const uploadKey = variant => uploadDisclosure("#fi-key", "answerKey", variant);
    const q1Summary = page.locator("#qm-disclosure-change");
    const confirm = page.locator("#qm-confirm-data");
    const choose = value => page.evaluate(value => {
      const input = document.getElementById("qm-disclosure-decision");
      input.value = value;
      input.dispatchEvent(new Event("change", {bubbles:true}));
    }, value);
    for (const language of ["french","english"]) {
      await uploadResults(language+"Results");
      await uploadKey(language+"Key");
      assert.match(await q1Summary.textContent(), /Q1.*Excluded as disclosure/);
      assert.equal(await confirm.isEnabled(), true);
      assert.deepEqual(await page.evaluate(() => [G.nQ,G.key.length]), [12,12]);
    }
    await uploadResults("explicitResults");
    await uploadKey("explicitKey");
    assert.match(await q1Summary.textContent(), /Q1.*Excluded as disclosure/);
    assert.equal(await page.locator("#qm-key-preview [data-upload-question=\"1\"] span").first().textContent(), "Q2");
    assert.match(await page.locator("#qm-preview").textContent(), /Q14 excluded because it is marked Unscored/);
    assert.equal(await confirm.isEnabled(), true);
    await choose("include");
    assert.match(await q1Summary.textContent(), /Q1.*Included in scoring/);
    assert.deepEqual(await page.evaluate(() => [G.nQ,G.key.length,G.qLabels[0]]), [13,13,"Question 1"]);
    await uploadResults("ambiguousResults");
    await uploadKey("ambiguousKey");
    assert.match(await q1Summary.textContent(), /Decision required/);
    assert.equal(await confirm.isDisabled(), true);
    assert.equal(await page.evaluate(() => confirmParsePreview("qm")), false);
    await choose("exclude");
    assert.equal(await confirm.isEnabled(), true);
    assert.deepEqual(await page.evaluate(() => {
      const decisions=G._auditEvents.filter(event => event.type==="questionmark_disclosure_reviewed");
      return decisions.map(event => event.details.decision);
    }), ["include", "exclude"]);

    await uploadResults("scoredResults");
    assert.equal(await confirm.isDisabled(), true, "a result/key mismatch on the final question must block");
    await uploadKey("scoredKey");
    assert.doesNotMatch(await page.locator("#qm-preview").textContent(), /Q14 excluded/);
    assert.deepEqual(await page.evaluate(() => [G.nQ,G.key.length,G.qLabels.at(-1)]), [13,13,"Question 14"]);

    await uploadResults("explicitResults");
    await uploadKey("explicitKey");
    const analysis = await page.evaluate(() => {
      confirmParsePreview("qm");
      _runAnalysis();
      renderDistractorReport("full");
      return {
        denominator:ExamSession.nQuestions,
        average:Number(G._lastAvg.toFixed(2)),
        mcq:G.mcq.map(question => question.q),
        dif:G.dif.map(question => question.q),
        distractor:buildDistractorReportData().questions.map(item => item.r.q),
        disclosureIdInMcq:document.getElementById("mcq-report").textContent.includes("990001/1"),
      };
    });
    const expected = Array.from({length:12}, (_, index) => "Question " + (index+2));
    assert.deepEqual(analysis, {denominator:12, average:61.25, mcq:expected, dif:expected,
      distractor:expected, disclosureIdInMcq:false});
    await page.close();
  }

  // Scantron receives the same blocking integrity gate as QuestionMark.
  {
    const validScantron = [
      "E\tMASTER\tAnswer Key\t\t1\t2\t3",
      "E\tS001\tStudent One\t\t1\t2\t3",
      "F\tS002\tStudent Two\t\t2\t2\t3",
    ].join("\n");
    const cases = [
      ["valid", validScantron, null],
      ["blank final response with MASTER padding", [
        "E\tMASTER\tAnswer Key\t\t1\t2\t3\t\t",
        "E\tS001\tStudent One\t\t1\t2\t",
        "F\tS002\tStudent Two\t\t2\t2\t3\t\t",
      ].join("\r\n"), null],
      ["missing MASTER marker", validScantron.replace("MASTER", "KEY"), /MASTER answer-key row/i],
      ["invalid embedded key", validScantron.replace("\t1\t2\t3\n", "\t1\t6\t3\n"), /MASTER answer-key value/i],
      ["missing interior key entry", validScantron.replace("\t1\t2\t3\n", "\t1\t\t3\n"), /MASTER answer-key value/i],
      ["blank student ID", validScantron.replace("\tS001\t", "\t\t"), /Blank student ID/i],
      ["duplicate student ID", validScantron.replace("\tS002\t", "\tS001\t"), /Duplicate student ID/i],
      ["truncated response row", validScantron.replace("\t1\t2\t3\nF", "\t1\t2\nF"), /did not contain all 3 response columns/i],
      ["unsupported response", validScantron.replace("\t1\t2\t3\nF", "\t1\t9\t3\nF"), /Unsupported response value/i],
    ];
    for (const [name, text, blockerPattern] of cases) {
      const page = await newPage();
      const actual = await page.evaluate(scantronText => {
        G_SOURCE = "scantron";
        G_DIF_ENABLED = false;
        parseScantronResults(scantronText);
        const beforeConfirm = {
          blockers: scantronUploadBlockers(),
          questions: G.nQ,
          firstStudentScores: G.students[0]?.scores,
          firstStudentOutcomes: G.students[0]?.outcomes,
          trailingResponses: scantronEnsureUploadValidation().trailingResponses,
          confirmDisabled: !!document.getElementById("sc-confirm-data")?.disabled,
          runDisabled: !!document.getElementById("btn-run")?.disabled,
          preview: document.getElementById("scantron-preview")?.innerText || "",
        };
        confirmParsePreview("scantron");
        return { ...beforeConfirm, confirmed: G_MCQ_CONFIRMED };
      }, text);
      if (!blockerPattern) {
        assert.deepEqual(actual.blockers, [], name);
        assert.equal(actual.confirmDisabled, false, name);
        assert.equal(actual.confirmed, true, name);
        if (name === "blank final response with MASTER padding") {
          assert.equal(actual.questions, 3);
          assert.deepEqual(actual.firstStudentScores, [1, 1, 0]);
          assert.deepEqual(actual.firstStudentOutcomes, ["a", "b", ""]);
          assert.equal(actual.trailingResponses, null);
        }
      } else {
        assert.ok(actual.blockers.some(message => blockerPattern.test(message)), `${name}: ${actual.blockers.join(" | ")}`);
        assert.equal(actual.confirmDisabled, true, name);
        assert.equal(actual.runDisabled, true, name);
        assert.equal(actual.confirmed, false, name);
        assert.match(actual.preview, /Must fix before analysis/i, name);
      }
      await page.close();
    }
  }

  // A short MASTER key with extra responses requires a file-specific acknowledgement.
  {
    const page = await newPage();
    await page.locator("#sp-auth-continue").click();
    await page.locator("#splash-screen").waitFor({ state: "hidden" });
    await page.evaluate(() => {
      setSource("scantron");
      G_DIF_ENABLED = false;
    });
    await openMcqUploadStep(page);

    const master = "E\tMASTER\tAnswer Key\t\t1\t2";
    const students = ["E\tS001\tStudent One\t\t1\t2", "F\tS002\tStudent Two\t\t2\t2"];
    const extra = [master + "\t", students[0] + "\t3", students[1] + "\t4\t5"].join("\n");
    const clean = [master, ...students].join("\n");
    async function uploadScantron(name, text) {
      await page.setInputFiles("#fi-main", { name, mimeType: "text/plain", buffer: Buffer.from(text) });
      await page.waitForFunction(filename => document.getElementById("scantron-preview").innerText.includes(filename), name);
    }

    const acknowledgement = page.locator("#sc-acknowledge-length");
    const confirm = page.locator("#sc-confirm-data");
    const run = page.locator("#btn-run");
    const footer = page.locator("#run-summary-mcq-text");
    const status = page.locator("#recon-status");
    const preview = page.locator("#sc-preview-data");
    const previewToggle = page.locator("#sc-preview-toggle");
    await uploadScantron("extra.txt", extra);
    await page.locator("#results-card-collapsed").waitFor({ state: "visible" });
    assert.match(await footer.textContent(), /2 questions.*2 students.*confirm.*exam length/i);
    assert.match(await status.innerText(), /1 required action before confirmation/i);
    assert.match(await page.locator("#sc-length-title").innerText(), /Confirm the 2-question exam length/i);
    assert.equal(await page.locator("#preflight-panel").isHidden(), true, "the queue replaces the repeated preflight status");
    assert.equal(await preview.isHidden(), true, "the raw tables start collapsed");
    await page.getByText("Show affected rows", { exact: false }).click();
    await page.locator(".validation-locations .upload-location-link").first().click();
    assert.equal(await preview.isVisible(), true, "an affected row opens a collapsed preview");
    assert.equal(await previewToggle.getAttribute("aria-expanded"), "true");
    assert.deepEqual(await page.evaluate(() => ({
      row: document.activeElement?.dataset.fileRow,
      highlighted: document.activeElement?.classList.contains("upload-location-active"),
    })), { row: "2", highlighted: true });
    await previewToggle.click();
    assert.equal(await preview.isHidden(), true);
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 850 });
    const layout = await page.locator(".validation-grid").evaluate(grid => {
      const [actions, summary] = [...grid.children].map(child => child.getBoundingClientRect());
      return { stacked: summary.top >= actions.bottom, withinViewport: summary.right <= innerWidth };
    });
    assert.deepEqual(layout, { stacked: true, withinViewport: true });
    await page.setViewportSize(viewport);
    assert.equal(await acknowledgement.isChecked(), false);
    assert.equal(await confirm.isDisabled(), true);
    assert.equal(await run.isDisabled(), true);
    assert.equal(await page.evaluate(() => confirmParsePreview("scantron")), false);
    await acknowledgement.focus();
    await acknowledgement.press("Space");
    assert.equal(await acknowledgement.isChecked(), true);
    assert.equal(await page.evaluate(() => document.activeElement?.id), "sc-acknowledge-length");
    assert.equal(await confirm.isEnabled(), true);
    assert.equal(await run.isDisabled(), true);
    assert.match(await status.innerText(), /No action required\. Ready to confirm/i);
    assert.match(await page.locator("#sc-length-title").innerText(), /Exam length confirmed/i);
    await page.locator("#sc-revalidate").click();
    assert.equal(await page.evaluate(() => document.activeElement?.id), "sc-revalidate");
    assert.equal(await acknowledgement.isChecked(), true);
    await acknowledgement.focus();
    await acknowledgement.press("Space");
    assert.equal(await confirm.isDisabled(), true);
    await acknowledgement.press("Space");
    await confirm.click();
    assert.equal(await run.isEnabled(), true);
    assert.match(await page.locator("#scantron-preview").innerText(), /additional responses excluded/i);
    assert.deepEqual(await page.evaluate(() => G._reconciliationConfirmation.snapshot.scantronExamLength), {
      questions: 2, affectedStudentRows: 2, acknowledged: true,
    });
    await run.click();

    const scoringSnapshot = () => page.evaluate(() => ({
      students: G._lastN, questions: G.nQ, denominator: ExamSession.nQuestions,
      scores: G.students.map(student => student.kt),
      average: G._lastAvg, alpha: G._lastAlpha, distribution: [G._distE, G._distF],
      items: G.mcq.map(item => ({ difficulty: item.p, discrimination: item.rpbis, distractors: item.distCounts })),
    }));
    const scoredWithExtra = await scoringSnapshot();
    assert.equal(scoredWithExtra.students, 2);
    assert.equal(scoredWithExtra.denominator, 2);
    assert.deepEqual(scoredWithExtra.scores, [2, 1]);
    assert.equal(scoredWithExtra.average, 75);
    await page.evaluate(() => goToSetup());

    await uploadScantron("replacement.txt", extra);
    assert.equal(await acknowledgement.isChecked(), false);
    assert.equal(await confirm.isDisabled(), true);
    assert.equal(await run.isDisabled(), true);
    await acknowledgement.click();
    assert.equal(await run.isDisabled(), true, "a previous run cannot confirm a replacement");
    await page.evaluate(() => { setSource("qm"); setSource("scantron"); });
    assert.equal(await acknowledgement.count(), 0);
    assert.equal(await run.isDisabled(), true);
    assert.equal(await footer.textContent(), "Not yet uploaded");

    await uploadScantron("duplicate.txt", extra.replace("S002", "S001"));
    assert.equal(await acknowledgement.isDisabled(), true);
    assert.equal(await confirm.isDisabled(), true);
    assert.equal(await run.isDisabled(), true);
    assert.match(await status.innerText(), /Must fix before analysis/i);
    assert.match(await page.locator("#scantron-preview").innerText(), /duplicate student ID/i);
    await uploadScantron("clean.txt", clean);
    assert.equal(await acknowledgement.count(), 0);
    await confirm.click();
    await run.click();
    assert.deepEqual(await scoringSnapshot(), scoredWithExtra);
    // Switch to stream statistics, exercise normalization and assign the remaining student.
    await page.evaluate(() => {
      goToSetup();
      document.getElementById("scantron-en-code").value = "MED2202";
      document.getElementById("scantron-fr-code").value = "MED2602";
      setStreamStatisticsEnabled(true);
    });
    const bilingual = [master, students[0].replace(/^E/, "med 2202"),
      students[1].replace(/^F/, "MED26 02"), "\tS003\tStudent Three\t\t1\t1"].join("\n");
    await uploadScantron("bilingual.txt", bilingual);
    assert.deepEqual(await page.evaluate(() => {
      const student = G.students.find(student => student.id === "S003");
      return { courseCode: student.courseCode, outcomes: student.outcomes };
    }), { courseCode: "", outcomes: ["a", "a"] });
    const assign = page.locator("#assign-language-streams");
    assert.equal(await confirm.isDisabled(), true);
    await assign.click();
    const manual = page.locator("#unmatched-rows select");
    assert.equal(await manual.count(), 1);
    await manual.selectOption("FR");
    await page.getByRole("button", { name: "Save assignments" }).click();
    assert.equal(await run.isDisabled(), true);
    await confirm.click();
    await run.click();
    const streamResult = () => page.evaluate(() => ({
      counts: [G._lastNE, G._lastNF], dif: G.dif.length,
      manual: G.students.map(student => student.streamAssignment || null),
      denominator: ExamSession.nQuestions,
    }));
    assert.deepEqual(await streamResult(), { counts: [1, 2], dif: 0, manual: [null, null, "FR"], denominator: 2 });
    await page.evaluate(() => {
      G.exclusions = { 0: { disposition: "credit", reason: "Synthetic baseline" } };
      _runAnalysis();
    });
    assert.deepEqual(await streamResult(), { counts: [1, 2], dif: 0, manual: [null, null, "FR"], denominator: 1 });
    await page.evaluate(() => {
      const backup = { fileType: SESSION_BACKUP_FILE_TYPE, schemaVersion: SESSION_BACKUP_SCHEMA_VERSION, session: buildSessionDraftState() };
      resetAll();
      importPortableSessionObject(backup);
    });
    assert.deepEqual(await streamResult(), { counts: [1, 2], dif: 0, manual: [null, null, "FR"], denominator: 1 });
    await page.evaluate(() => {
      goToSetup();
      const field = document.getElementById("scantron-fr-code");
      field.value = "MED 2202";
      field.dispatchEvent(new Event("change"));
    });
    assert.equal(await confirm.isDisabled(), true);
    assert.equal(await run.isDisabled(), true);
    assert.equal(await assign.count(), 0);
    assert.match(await page.locator("#scantron-preview").innerText(), /Use different English and French codes/i);
    await uploadScantron("reset-diagnostics.txt", extra.replace("S002", "S001"));
    await page.locator("#btn-menu-topbar").click();
    await page.getByRole("menuitem", { name: "Upload Diagnostics" }).click();
    const scantronDiagnostics = page.getByRole("dialog", { name: "Upload Diagnostics" });
    assert.match(await scantronDiagnostics.innerText(), /reset-diagnostics\.txt/);
    assert.match(await scantronDiagnostics.innerText(), /Duplicate student ID.*S001/i);
    await assertStartOverClearsDiagnostics(page, 1);
    await page.close();
  }

  // Exercise the actual drop and picker handlers, controlling read completion
  // so the newer selection always finishes first.
  {
    const page = await loadPair(baseResults, baseKey);
    await page.evaluate(() => {
      const read = File.prototype.arrayBuffer;
      const held = new Map();
      window.holdUpload = name => {
        let release, fail;
        const gate = new Promise((resolve, reject) => { release = resolve; fail = reject; });
        held.set(name, gate);
        return { release, fail };
      };
      File.prototype.arrayBuffer = async function() {
        if (held.has(this.name)) await held.get(this.name);
        return read.call(this);
      };
      const load = window.loadSourceUpload;
      window.loadSourceUpload = (...args) => (window.lastUpload = load(...args));
      window.dropFile = (zone, file) => {
        const transfer = new DataTransfer();
        transfer.items.add(file);
        document.getElementById(zone).dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
        return window.lastUpload;
      };
    });
    const failed = await page.evaluate(async () => {
      confirmParsePreview("qm");
      const confirmedBefore = G_MCQ_CONFIRMED;
      const held = holdUpload("unreadable.xlsx");
      const reading = dropFile("ua-key", new File(["unreadable"], "unreadable.xlsx"));
      const pending = { keys: G.key.length, confirmed: G_MCQ_CONFIRMED, audit: !!G._sourceFiles.answerKey,
        runnable: !document.getElementById("btn-run").disabled };
      held.fail(new Error("Synthetic read failure"));
      await reading;
      return { confirmedBefore, pending, blockers: qmUploadBlockers(), students: G.students.length,
        diagnosticFile: _dbgStore["feedback-key"].filename, confirmedAfter: confirmParsePreview("qm") };
    });
    assert.deepEqual(failed, { confirmedBefore: true, pending: { keys: 0, confirmed: false, audit: false, runnable: false },
      blockers: ["Synthetic read failure"], students: 40, diagnosticFile: "unreadable.xlsx", confirmedAfter: false });

    await page.setInputFiles("#fi-key", baseKey);
    await page.evaluate(() => window.lastUpload);
    assert.equal(await page.evaluate(() => { confirmParsePreview("qm"); return G_MCQ_CONFIRMED; }), true);

    const markers = ["Question 2: First file comment.", "Question 3: Second file comment."];
    const books = await page.evaluate(comments => comments.map(comment => {
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Assessment", "Comments Ss"], ["Exam", comment]]), "Feedback");
      return Array.from(new Uint8Array(XLSX.write(wb, {type:"array", bookType:"xlsx"})));
    }), markers);
    await page.evaluate(bytes => {
      G_ANALYSIS_TYPE = "both";
      window.oldFeedback = holdUpload("first.xlsx");
      window.firstRead = dropFile("combined-fb-upload-zone", new File([Uint8Array.from(bytes)], "first.xlsx"));
    }, books[0]);
    await page.setInputFiles("#combined-fb-file-input", { name: "second.xlsx", mimeType: mime[".xlsx"], buffer: Buffer.from(books[1]) });
    const winner = await page.evaluate(async () => {
      await window.lastUpload;
      oldFeedback.release();
      await window.firstRead;
      return { raw: FB.raw, filename: document.getElementById("combined-fb-upload-label").textContent,
        audit: G._sourceFiles.feedback.name, hash: G._sourceFiles.feedback.sha256 };
    });
    assert.deepEqual(winner, { raw: [markers[1]], filename: "second.xlsx", audit: "second.xlsx",
      hash: createHash("sha256").update(Buffer.from(books[1])).digest("hex") });

    const alerts = [];
    page.on("dialog", async dialog => { alerts.push(dialog.message()); await dialog.dismiss(); });
    const rejected = await page.evaluate(async bytes => {
      const held = holdUpload("late.xlsx");
      const reading = dropFile("fb-upload-zone", new File([Uint8Array.from(bytes)], "late.xlsx"));
      await dropFile("fb-upload-zone", new File([new Uint8Array(FEEDBACK_FILE_MAX_BYTES + 1)], "oversized.xlsx"));
      held.release();
      await reading;
      return { count: FB.raw.length, metadata: !!G._sourceFiles.feedback, ready: FB.ready,
        runDisabled: document.getElementById("btn-fb-run").disabled };
    }, books[0]);
    assert.deepEqual(rejected, { count: 0, metadata: false, ready: false, runDisabled: true });
    assert.ok(alerts.some(message => message.includes("25 MB")));
    await page.close();
  }

  // QuestionMark filter settings below the results table are not student rows.
  {
    const page = await newPage();
    const results = await fs.readFile(baseResults);
    const workbooks = await page.evaluate(bytes => {
      const wb = XLSX.read(new Uint8Array(bytes), {type:"array"});
      const name = wb.SheetNames[0];
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], {header:1, defval:""});
      rows.pop(); // The golden fixture already ends with a single Filter row.
      rows[3][2] = "Status"; // Keep a real student whose surname is Status.
      rows.push([], ["Filter"], ["Status", "Any Status"]);
      return [0,2].map(shift => {
        const shifted = rows.map(row => [...Array(shift).fill(""), ...row]);
        wb.Sheets[name] = XLSX.utils.aoa_to_sheet(shifted);
        return Array.from(new Uint8Array(XLSX.write(wb, {type:"array", bookType:"xlsx"})));
      });
    }, [...results]);
    for (const [i,bytes] of workbooks.entries()) {
      const name = "results-footer-"+i+".xlsx";
      await page.setInputFiles("#fi-main", {name, mimeType:mime[".xlsx"], buffer:Buffer.from(bytes)});
      await page.waitForFunction(name => G._sourceFiles.results?.name===name, name);
      if (i===0) await upload(page,"#fi-key",baseKey);
      assert.deepEqual(await page.evaluate(() => ({
        students:G.students.length, count:G.nQ, surname:G.students[0].last, blockers:qmUploadBlockers(),
        footerStudent:G.students.some(student => student.id.toLowerCase()==="any status"),
      })), {students:40,count:12,surname:"Status",blockers:[],footerStudent:false});
    }
    assert.deepEqual(await page.evaluate(() => {
      confirmParsePreview("qm");
      _runAnalysis();
      return [ExamSession.nStudents,Number(G._lastAvg.toFixed(2))];
    }),[40,61.25]);
    await page.close();
  }

  // A failed feedback replacement must clear the previously valid parse, and a
  // detected comment column with no substantive comments must not become runnable.
  {
    const builderPage = await newPage();
    const emptyWorkbookBytes = await builderPage.evaluate(() => {
      const wb = XLSX.utils.book_new();
      const ws = XLSX.utils.aoa_to_sheet([["Assessment", "Comments Ss"], ["Synthetic", ""], ["Synthetic", "ok"]]);
      XLSX.utils.book_append_sheet(wb, ws, "Feedback");
      return Array.from(new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" })));
    });
    await builderPage.close();
    const emptyFeedback = path.join(tempDir, "feedback_no_substantive_comments.xlsx");
    await fs.writeFile(emptyFeedback, Buffer.from(emptyWorkbookBytes));

    const page = await newPage();
    const alerts = [];
    page.on("dialog", async dialog => { alerts.push(dialog.message()); await dialog.dismiss(); });
    await page.evaluate(() => { G_ANALYSIS_TYPE = "fb"; });
    await upload(page, "#fb-file-input", baseFeedback);
    assert.ok(await page.evaluate(() => FB.parsed.length > 0), "valid feedback fixture must establish prior parsed state");
    await upload(page, "#fb-file-input", emptyFeedback);
    await page.waitForTimeout(100);
    const feedbackState = await page.evaluate(() => ({
      raw: FB.raw.length,
      parsed: FB.parsed.length,
      ready: FB.ready,
      runDisabled: document.getElementById("btn-fb-run").disabled,
      loaded: document.getElementById("fb-upload-zone").classList.contains("ur-loaded"),
      label: document.getElementById("fb-upload-label").textContent,
    }));
    assert.deepEqual(feedbackState, {
      raw: 0, parsed: 0, ready: false, runDisabled: true, loaded: false,
      label: "Drop file here or click to browse",
    });
    assert.ok(alerts.some(message => /No substantive feedback comments/i.test(message)), alerts.join(" | "));
    await page.close();
  }

  // Ambiguous feedback layouts require an explicit choice, exact headers outrank
  // loose "comment" matches, and excessive workbook dimensions are rejected.
  {
    const page = await newPage();
    const layoutAudit = await page.evaluate(() => {
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Assessment", "Comments Ss"], ["A", "First comment"], ["A", "Second comment"]]), "English");
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Assessment", "Comments Ss"], ["A", "Premier commentaire"], ["A", "Deuxième commentaire"]]), "French");
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Internal comments"], ["Not student feedback"]]), "Metadata");
      const candidates = feedbackWorkbookLayoutCandidates(wb);
      const originalPrompt = window.prompt;
      let promptText = "";
      window.prompt = message => { promptText = message; return "2"; };
      const selected = selectFeedbackWorkbookLayout(candidates);
      window.prompt = originalPrompt;
      let oversizeError = "";
      const oversized = { SheetNames: ["Huge"], Sheets: { Huge: { "!ref": "A1:A50001" } } };
      try { validateFeedbackWorkbookBounds({ size: 100 }, oversized); } catch (error) { oversizeError = error.message; }
      return {
        topNames: candidates.slice(0, 3).map(item => item.sheetName),
        topScores: candidates.slice(0, 3).map(item => item.score),
        selected: selected.sheetName,
        promptText,
        oversizeError,
      };
    });
    assert.deepEqual(layoutAudit.topNames.slice(0, 2), ["English", "French"]);
    assert.deepEqual(layoutAudit.topScores.slice(0, 2), [6, 6]);
    assert.equal(layoutAudit.selected, "French");
    assert.match(layoutAudit.promptText, /multiple equally likely feedback columns/i);
    assert.match(layoutAudit.oversizeError, /50,000-row limit/i);
    await page.close();
  }

  // CSV parsing preserves RFC-style quoted content and rejects malformed quoting.
  {
    const page = await newPage();
    const csvAudit = await page.evaluate(() => {
      const valid = '\uFEFFName,Comment,Quote\r\n"Student, One","First line\r\nSecond line","She said ""review"""\r\n\r\nStudent Two, Plain value ,Done';
      const rows = parseCSVToRows(valid);
      const errors = [];
      [
        'A,B\n"unclosed,value',
        'A,B\nplain"quote,value',
        'A,B\n"closed"junk,value',
      ].forEach(value => {
        try { parseCSVToRows(value); errors.push(""); }
        catch (error) { errors.push(error.message); }
      });
      return { rows, errors };
    });
    assert.deepEqual(csvAudit.rows, [
      ["Name", "Comment", "Quote"],
      ["Student, One", "First line\nSecond line", 'She said "review"'],
      ["Student Two", "Plain value", "Done"],
    ]);
    assert.match(csvAudit.errors[0], /Unclosed quoted field/i);
    assert.match(csvAudit.errors[1], /Unexpected quote/i);
    assert.match(csvAudit.errors[2], /Unexpected character after a closing quote/i);
    await page.close();
  }

  assert.deepEqual(browserErrors, []);
  console.log("PASS: malformed QuestionMark, Scantron, and feedback uploads block, warn, accept, and clear stale state as designed.");
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
  await fs.rm(tempDir, { recursive: true, force: true });
}
