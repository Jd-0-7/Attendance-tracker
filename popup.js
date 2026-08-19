// ---------- Storage helpers ----------
const STORAGE_KEY = "attendkeeper_data_v1";

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function todayStr() {
  const d = new Date();
  const off = d.getTimezoneOffset();
  const local = new Date(d.getTime() - off * 60000);
  return local.toISOString().slice(0, 10);
}

async function loadData() {
  return new Promise((resolve) => {
    chrome.storage.local.get([STORAGE_KEY], (res) => {
      const data = res[STORAGE_KEY] || { subjects: [], records: [] };
      resolve(data);
    });
  });
}

async function saveData(data) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [STORAGE_KEY]: data }, resolve);
  });
}

// ---------- App state ----------
let STATE = { subjects: [], records: [] };
let expandedSubjectId = null;
let markStatus = "present";
let recordEditStatus = "present";
let editingRecordId = null;
let editingSubjectId = null;
let pendingImportRows = null; // parsed rows ready to import (day-based long/wide formats)
let pendingSummaryStudents = null; // parsed student rows (consolidated report format)
let pendingImportKind = null; // "detail" | "summary"

// ---------- Stats ----------
function statsFor(subjectId) {
  const subj = STATE.subjects.find((s) => s.id === subjectId);
  const baseTotal = subj?.baseTotal || 0;
  const basePresent = subj?.basePresent || 0;
  const recs = STATE.records.filter((r) => r.subjectId === subjectId);
  const total = baseTotal + recs.length;
  const present = basePresent + recs.filter((r) => r.status === "present").length;
  const percent = total === 0 ? 0 : Math.round((present / total) * 1000) / 10;
  return { total, present, percent };
}

// How many more classes you need to attend (in a row) to reach the target %,
// or how many you can afford to miss and stay at/above it.
function neededInfo(present, total, targetPct) {
  if (total === 0) return { type: "none" };
  const percent = (present / total) * 100;
  const t = Math.min(99.9, Math.max(0, targetPct));

  if (percent >= targetPct) {
    if (targetPct <= 0) return { type: "safe", value: Infinity };
    const safeToMiss = Math.floor((present * 100) / targetPct - total);
    return { type: "safe", value: Math.max(0, safeToMiss) };
  }
  if (targetPct >= 100) return { type: "unreachable" };
  const need = Math.ceil((t / 100 * total - present) / (1 - t / 100));
  return { type: "need", value: Math.max(1, need) };
}

function computeOverall() {
  let present = 0;
  let total = 0;
  for (const subj of STATE.subjects) {
    const s = statsFor(subj.id);
    present += s.present;
    total += s.total;
  }
  const percent = total === 0 ? 0 : Math.round((present / total) * 1000) / 10;
  return { present, total, percent };
}

function findOrCreateSubjectByName(name) {
  const clean = name.trim();
  let subj = STATE.subjects.find(
    (s) => s.name.toLowerCase() === clean.toLowerCase()
  );
  if (!subj) {
    subj = { id: uid(), name: clean, target: 75, baseTotal: 0, basePresent: 0, createdAt: Date.now() };
    STATE.subjects.push(subj);
  }
  return subj;
}

// ---------- Rendering: Dashboard ----------
function renderSubjectList() {
  const list = document.getElementById("subjectList");
  const empty = document.getElementById("emptyState");
  list.innerHTML = "";

  if (STATE.subjects.length === 0) {
    empty.hidden = false;
    return;
  }
  empty.hidden = true;

  const sorted = [...STATE.subjects].sort((a, b) =>
    a.name.localeCompare(b.name)
  );

  for (const subj of sorted) {
    const { total, present, percent } = statsFor(subj.id);
    const target = subj.target ?? 75;
    const belowTarget = total > 0 && percent < target;
    const hint = neededInfo(present, total, target);

    const card = document.createElement("div");
    card.className = "subject-card" + (expandedSubjectId === subj.id ? " expanded" : "");
    card.dataset.id = subj.id;

    card.innerHTML = `
      <div class="subject-card-top">
        <div class="subject-name-block">
          <p class="subject-name">${escapeHtml(subj.name)}</p>
          <p class="subject-meta${belowTarget ? " below-target" : ""}">${present}/${total} classes${total ? ` · target ${target}%` : ""}</p>
          ${buildNeededHintHtml(hint, target)}
        </div>
        <div class="stamp${belowTarget ? " low" : ""}"><span>${total ? percent + "%" : "—"}</span></div>
      </div>
      <div class="subject-card-body">
        <div class="subject-card-actions">
          <button class="ghost-btn" data-action="edit-subject">Rename / target / prior hours</button>
          <button class="ghost-btn" data-action="mark-this">Mark today</button>
        </div>
        ${subj.baseTotal ? `<p class="import-summary">Includes ${subj.basePresent || 0}/${subj.baseTotal} prior classes from an imported summary.</p>` : ""}
        <div class="record-list" data-records-for="${subj.id}"></div>
      </div>
    `;

    card.querySelector(".subject-card-top").addEventListener("click", () => {
      expandedSubjectId = expandedSubjectId === subj.id ? null : subj.id;
      renderSubjectList();
    });

    card.querySelector('[data-action="edit-subject"]').addEventListener("click", (e) => {
      e.stopPropagation();
      openSubjectModal(subj.id);
    });

    card.querySelector('[data-action="mark-this"]').addEventListener("click", (e) => {
      e.stopPropagation();
      switchTab("mark");
      document.getElementById("markSubject").value = subj.id;
    });

    list.appendChild(card);

    if (expandedSubjectId === subj.id) {
      const recWrap = card.querySelector(`[data-records-for="${subj.id}"]`);
      const recs = STATE.records
        .filter((r) => r.subjectId === subj.id)
        .sort((a, b) => b.date.localeCompare(a.date))
        .slice(0, 25);
      if (recs.length === 0) {
        recWrap.innerHTML = `<p class="import-summary">No entries yet.</p>`;
      } else {
        recWrap.innerHTML = "";
        recs.forEach((r) => recWrap.appendChild(buildRecordRow(r, false)));
      }
    }
  }
}

function buildRecordRow(record, showSubjectName) {
  const row = document.createElement("div");
  row.className = "record-row";
  const subjName = showSubjectName
    ? STATE.subjects.find((s) => s.id === record.subjectId)?.name || "Unknown"
    : "";
  row.innerHTML = `
    <span class="record-date">${record.date}</span>
    <span class="record-status-dot ${record.status}"></span>
    ${showSubjectName ? `<span class="record-subject">${escapeHtml(subjName)}</span>` : `<span class="record-subject">${record.status === "present" ? "Present" : "Absent"}</span>`}
    ${record.note ? `<span class="record-note">${escapeHtml(record.note)}</span>` : ""}
  `;
  row.addEventListener("click", () => openRecordModal(record.id));
  return row;
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

// ---------- Mark tab ----------
function renderMarkSubjectOptions() {
  const sel = document.getElementById("markSubject");
  const prev = sel.value;
  sel.innerHTML = "";
  const sorted = [...STATE.subjects].sort((a, b) => a.name.localeCompare(b.name));
  if (sorted.length === 0) {
    sel.innerHTML = `<option value="">Add a subject first</option>`;
    return;
  }
  sorted.forEach((s) => {
    const opt = document.createElement("option");
    opt.value = s.id;
    opt.textContent = s.name;
    sel.appendChild(opt);
  });
  if (sorted.some((s) => s.id === prev)) sel.value = prev;
}

function renderRecentList() {
  const wrap = document.getElementById("recentList");
  wrap.innerHTML = "";
  const recs = [...STATE.records].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 15);
  if (recs.length === 0) {
    wrap.innerHTML = `<p class="import-summary">No entries yet. Mark your first class above.</p>`;
    return;
  }
  recs.forEach((r) => wrap.appendChild(buildRecordRow(r, true)));
}

function setMarkStatus(status) {
  markStatus = status;
  document.querySelectorAll("#markForm .status-opt").forEach((btn) => {
    btn.classList.toggle("selected", btn.dataset.status === status);
  });
}

// ---------- Subject modal ----------
function openSubjectModal(subjectId) {
  editingSubjectId = subjectId || null;
  const modal = document.getElementById("subjectModal");
  const title = document.getElementById("subjectModalTitle");
  const nameInput = document.getElementById("subjectNameInput");
  const targetInput = document.getElementById("subjectTargetInput");
  const basePresentInput = document.getElementById("subjectBasePresentInput");
  const baseTotalInput = document.getElementById("subjectBaseTotalInput");
  const deleteBtn = document.getElementById("subjectModalDelete");

  if (subjectId) {
    const subj = STATE.subjects.find((s) => s.id === subjectId);
    title.textContent = "Edit subject";
    nameInput.value = subj.name;
    targetInput.value = subj.target ?? 75;
    basePresentInput.value = subj.basePresent || 0;
    baseTotalInput.value = subj.baseTotal || 0;
    deleteBtn.hidden = false;
  } else {
    title.textContent = "Add subject";
    nameInput.value = "";
    targetInput.value = 75;
    basePresentInput.value = 0;
    baseTotalInput.value = 0;
    deleteBtn.hidden = true;
  }
  modal.hidden = false;
  nameInput.focus();
}

function closeSubjectModal() {
  document.getElementById("subjectModal").hidden = true;
  editingSubjectId = null;
}

// ---------- Record modal ----------
function openRecordModal(recordId) {
  editingRecordId = recordId;
  const record = STATE.records.find((r) => r.id === recordId);
  document.getElementById("recordDateInput").value = record.date;
  document.getElementById("recordNoteInput").value = record.note || "";
  recordEditStatus = record.status;
  document.querySelectorAll("#recordStatusToggle .status-opt").forEach((btn) => {
    btn.classList.toggle("selected", btn.dataset.status === recordEditStatus);
  });
  document.getElementById("recordModal").hidden = false;
}

function closeRecordModal() {
  document.getElementById("recordModal").hidden = true;
  editingRecordId = null;
}

// ---------- Tabs ----------
function switchTab(name) {
  document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${name}`));
}

function buildNeededHintHtml(hint, target) {
  if (hint.type === "none") return "";
  if (hint.type === "need") {
    return `<p class="needed-hint warn">Attend ${hint.value} more in a row to reach ${target}%</p>`;
  }
  if (hint.type === "unreachable") {
    return `<p class="needed-hint warn">Can't reach ${target}% from here by attending alone</p>`;
  }
  if (hint.type === "safe") {
    return hint.value > 0
      ? `<p class="needed-hint ok">Can miss ${hint.value} more and stay ≥${target}%</p>`
      : `<p class="needed-hint ok">Right at the line — don't miss the next one</p>`;
  }
  return "";
}

function renderOverallBanner() {
  const banner = document.getElementById("overallBanner");
  const { present, total, percent } = computeOverall();
  if (total === 0) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  document.getElementById("overallBannerPct").textContent = `${percent}%`;
  document.getElementById("overallBannerCounts").textContent = `(${present}/${total})`;
  const circumference = 2 * Math.PI * 16;
  const fillLen = (percent / 100) * circumference;
  const ring = document.getElementById("overallRingMiniFill");
  ring.setAttribute("stroke-dasharray", `${fillLen} ${circumference}`);
  ring.setAttribute("stroke", percent >= 75 ? "#5C8A63" : "#B1583D");
}

function renderCharts() {
  const empty = document.getElementById("chartsEmpty");
  const content = document.getElementById("chartsContent");

  if (STATE.subjects.length === 0) {
    empty.hidden = false;
    content.hidden = true;
    return;
  }
  empty.hidden = true;
  content.hidden = false;

  const { present, total, percent } = computeOverall();
  document.getElementById("overviewRingPct").textContent = total ? `${percent}%` : "—";
  document.getElementById("overviewCounts").textContent = total ? `${present} of ${total} classes attended` : "No entries yet";
  document.getElementById("overviewSubjectCount").textContent = `${STATE.subjects.length} subject${STATE.subjects.length === 1 ? "" : "s"} tracked`;

  const circumference = 2 * Math.PI * 50;
  const fillLen = total ? (percent / 100) * circumference : 0;
  const ring = document.getElementById("overviewRingFill");
  ring.setAttribute("stroke-dasharray", `${fillLen} ${circumference}`);
  ring.setAttribute("stroke", percent >= 75 || total === 0 ? "#5C8A63" : "#B1583D");

  const barsWrap = document.getElementById("subjectBars");
  barsWrap.innerHTML = "";
  const sorted = [...STATE.subjects].sort((a, b) => {
    const pa = statsFor(a.id).percent;
    const pb = statsFor(b.id).percent;
    return pa - pb; // worst first
  });

  sorted.forEach((subj) => {
    const stats = statsFor(subj.id);
    const target = subj.target ?? 75;
    const ok = stats.total > 0 && stats.percent >= target;
    const hint = neededInfo(stats.present, stats.total, target);

    const row = document.createElement("div");
    row.className = "bar-row";
    row.innerHTML = `
      <div class="bar-row-label">
        <span class="bar-row-name">${escapeHtml(subj.name)}</span>
        <span class="bar-row-pct ${ok ? "ok" : "warn"}">${stats.total ? stats.percent + "%" : "—"}</span>
      </div>
      <div class="bar-track">
        <div class="bar-fill ${ok ? "ok" : "warn"}" style="width:${Math.min(100, stats.percent)}%"></div>
        <div class="bar-target-tick" style="left:${target}%"></div>
      </div>
      <p class="bar-row-hint">${hintText(hint, target)}</p>
    `;
    barsWrap.appendChild(row);
  });
}

function hintText(hint, target) {
  if (hint.type === "none") return "No entries yet";
  if (hint.type === "need") return `Needs ${hint.value} in a row to hit ${target}%`;
  if (hint.type === "unreachable") return `Can't reach ${target}% from here`;
  if (hint.type === "safe") return hint.value > 0 ? `${hint.value} to spare above ${target}%` : `Right at ${target}% — no room to spare`;
  return "";
}

// ---------- Rerender everything ----------
function renderAll() {
  renderSubjectList();
  renderMarkSubjectOptions();
  renderRecentList();
  renderOverallBanner();
  renderCharts();
}

// ---------- Excel import ----------
function parseWorkbook(arrayBuffer) {
  const wb = XLSX.read(arrayBuffer, { type: "array", cellDates: true });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  // Keep raw (non-filtered) rows so row positions still line up with merged-cell
  // layouts used by the consolidated-report format.
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: "" });
  return rows;
}

function cellStr(v) {
  return String(v ?? "").trim();
}

// Detects and parses the "consolidated attendance report" layout: a header row
// with ROLL NO / NAME, subject codes spanning 2 columns each (hours attended +
// Atten %), and usually a course-code -> course-name lookup table further down.
function tryParseSummaryFormat(rows) {
  let headerIdx = -1;
  let rollCol = -1;
  let nameCol = -1;

  for (let i = 0; i < rows.length; i++) {
    const lower = rows[i].map((c) => cellStr(c).toLowerCase());
    const rc = lower.findIndex((c) => c === "roll no" || c === "rollno" || c === "roll number");
    const nc = lower.findIndex((c) => c === "name" || c === "student name");
    if (rc !== -1 && nc !== -1) {
      headerIdx = i;
      rollCol = rc;
      nameCol = nc;
      break;
    }
  }
  if (headerIdx === -1) return null; // not this format

  const headerRow = rows[headerIdx];
  const subHeaderRow = rows[headerIdx + 1] || [];

  const subjectCols = [];
  const startCol = Math.max(rollCol, nameCol) + 1;
  for (let c = startCol; c < headerRow.length; c++) {
    const code = cellStr(headerRow[c]);
    if (!code) continue;
    if (/overall/i.test(code)) break; // stop at "Overall attendance" summary column
    const subHeaderText = cellStr(subHeaderRow[c]);
    const hoursMatch = subHeaderText.match(/(\d+(\.\d+)?)/);
    subjectCols.push({
      code,
      hoursCol: c,
      pctCol: c + 1,
      headerTotal: hoursMatch ? Number(hoursMatch[1]) : null,
    });
  }
  if (subjectCols.length === 0) return null;

  // Course code -> full course name lookup (optional, may not exist).
  // Keep both an ordered list (for positional matching, since some reports
  // reuse the same course code for two different courses e.g. a theory
  // paper and its lab) and a map (fallback when counts don't line up).
  const courseList = [];
  const courseMap = {};
  for (let i = 0; i < rows.length; i++) {
    const lower = rows[i].map((c) => cellStr(c).toLowerCase());
    const nameIdx = lower.findIndex((c) => c === "course name");
    const codeIdx = lower.findIndex((c) => c === "course code");
    if (nameIdx !== -1 && codeIdx !== -1) {
      for (let r = i + 1; r < rows.length; r++) {
        const code = cellStr(rows[r][codeIdx]);
        const name = cellStr(rows[r][nameIdx]);
        if (!code && !name) break;
        if (code) {
          courseList.push({ code, name: name || code });
          if (!(code.toLowerCase() in courseMap)) courseMap[code.toLowerCase()] = name || code;
        }
      }
      break;
    }
  }
  const usePositional = courseList.length === subjectCols.length;

  // Student data rows
  const students = [];
  for (let r = headerIdx + 2; r < rows.length; r++) {
    const row = rows[r];
    const roll = cellStr(row[rollCol]);
    const name = cellStr(row[nameCol]);
    if (!roll && !name) break; // end of the data block
    if (!name) continue;

    const usedNames = new Set();
    const subjects = [];
    subjectCols.forEach((sc, idx) => {
      const attendedRaw = row[sc.hoursCol];
      const pctRaw = row[sc.pctCol];
      const attended = parseFloat(attendedRaw);
      const pct = parseFloat(pctRaw);
      if (isNaN(attended)) return;
      let total = sc.headerTotal;
      if (!total || isNaN(total)) {
        total = !isNaN(pct) && pct > 0 ? Math.round((attended / pct) * 100) : attended;
      }
      let fullName = usePositional ? courseList[idx].name : (courseMap[sc.code.toLowerCase()] || sc.code);
      // Disambiguate if a course code was reused for two different courses
      // and positional matching wasn't available to tell them apart.
      if (usedNames.has(fullName.toLowerCase())) {
        fullName = `${fullName} (${sc.code} #${idx + 1})`;
      }
      usedNames.add(fullName.toLowerCase());
      subjects.push({ code: sc.code, name: fullName, attended, total });
    });
    if (subjects.length) students.push({ roll, name, subjects });
  }

  if (students.length === 0) return null;
  return { students };
}

function normalizeDate(val) {
  if (!val) return null;
  if (val instanceof Date && !isNaN(val)) {
    const off = val.getTimezoneOffset();
    const local = new Date(val.getTime() - off * 60000);
    return local.toISOString().slice(0, 10);
  }
  const str = String(val).trim();
  // Try native Date parsing
  const asDate = new Date(str);
  if (!isNaN(asDate) && /\d{4}/.test(str)) {
    const off = asDate.getTimezoneOffset();
    const local = new Date(asDate.getTime() - off * 60000);
    return local.toISOString().slice(0, 10);
  }
  // Try DD/MM/YYYY or DD-MM-YYYY
  const m = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (m) {
    let [, d, mo, y] = m;
    if (y.length === 2) y = "20" + y;
    const dt = new Date(Number(y), Number(mo) - 1, Number(d));
    if (!isNaN(dt)) return dt.toISOString().slice(0, 10);
  }
  return null;
}

function normalizeStatus(val) {
  const str = String(val).trim().toLowerCase();
  if (["p", "present", "1", "yes", "y", "true"].includes(str)) return "present";
  if (["a", "absent", "0", "no", "n", "false"].includes(str)) return "absent";
  return null;
}

function tryParseImport(rowsRaw) {
  const rows = rowsRaw.filter((r) => r.some((c) => String(c).trim() !== ""));
  if (rows.length < 2) return { error: "Sheet needs a header row plus at least one data row." };
  const header = rows[0].map((h) => String(h).trim().toLowerCase());
  const dataRows = rows.slice(1);

  const subjectIdx = header.findIndex((h) => h.includes("subject"));
  const dateIdx = header.findIndex((h) => h.includes("date"));
  const statusIdx = header.findIndex((h) => h.includes("status") || h.includes("attendance"));

  const parsed = [];
  const warnings = [];

  if (subjectIdx !== -1 && dateIdx !== -1 && statusIdx !== -1) {
    // LONG FORMAT
    dataRows.forEach((row, i) => {
      const subjectName = String(row[subjectIdx] || "").trim();
      const date = normalizeDate(row[dateIdx]);
      const status = normalizeStatus(row[statusIdx]);
      if (!subjectName || !date || !status) {
        warnings.push(`Row ${i + 2}: skipped (could not read subject/date/status)`);
        return;
      }
      parsed.push({ subjectName, date, status });
    });
  } else if (dateIdx !== -1 && header.length >= 2) {
    // WIDE FORMAT: date column + one column per subject
    const subjectCols = header
      .map((h, idx) => ({ h, idx }))
      .filter(({ idx }) => idx !== dateIdx && idx !== subjectIdx);
    dataRows.forEach((row, i) => {
      const date = normalizeDate(row[dateIdx]);
      if (!date) {
        warnings.push(`Row ${i + 2}: skipped (unrecognized date)`);
        return;
      }
      subjectCols.forEach(({ h, idx }) => {
        const cell = row[idx];
        if (cell === undefined || String(cell).trim() === "") return;
        const status = normalizeStatus(cell);
        if (!status) {
          warnings.push(`Row ${i + 2}, col "${rows[0][idx]}": unrecognized value "${cell}"`);
          return;
        }
        parsed.push({ subjectName: String(rows[0][idx]).trim(), date, status });
      });
    });
  } else {
    return {
      error:
        "Couldn't detect the layout. Make sure there's a header row with a 'Date' column, plus either a 'Subject'+'Status' pair or one column per subject.",
    };
  }

  return { parsed, warnings };
}

function renderImportPreview(parsed, warnings) {
  document.getElementById("importStudentPicker").hidden = true;
  const previewBlock = document.getElementById("importPreview");
  const summary = document.getElementById("importSummary");
  const tableWrap = document.getElementById("importTableWrap");

  const subjNames = [...new Set(parsed.map((p) => p.subjectName))];
  summary.textContent = `${parsed.length} entries across ${subjNames.length} subject${subjNames.length === 1 ? "" : "s"}.` +
    (warnings.length ? ` ${warnings.length} row(s) skipped.` : "");

  const rowsToShow = parsed.slice(0, 50);
  let html = "<table><thead><tr><th>Subject</th><th>Date</th><th>Status</th></tr></thead><tbody>";
  rowsToShow.forEach((p) => {
    html += `<tr><td>${escapeHtml(p.subjectName)}</td><td>${p.date}</td><td>${p.status}</td></tr>`;
  });
  html += "</tbody></table>";
  if (parsed.length > 50) {
    html += `<p class="import-summary" style="padding:6px 8px;">…and ${parsed.length - 50} more</p>`;
  }
  tableWrap.innerHTML = html;
  previewBlock.hidden = false;
}

function renderSummaryPreview(students) {
  const previewBlock = document.getElementById("importPreview");
  const picker = document.getElementById("importStudentPicker");
  const select = document.getElementById("importStudentSelect");

  if (students.length > 1) {
    picker.hidden = false;
    select.innerHTML = students
      .map((s, i) => `<option value="${i}">${escapeHtml(s.name)}${s.roll ? " (" + escapeHtml(s.roll) + ")" : ""}</option>`)
      .join("");
    select.onchange = () => renderSummaryStudentTable(students[Number(select.value)]);
  } else {
    picker.hidden = true;
  }

  renderSummaryStudentTable(students[0]);
  previewBlock.hidden = false;
}

function renderSummaryStudentTable(student) {
  const summary = document.getElementById("importSummary");
  const tableWrap = document.getElementById("importTableWrap");

  const totalAttended = student.subjects.reduce((a, s) => a + s.attended, 0);
  const totalConducted = student.subjects.reduce((a, s) => a + s.total, 0);
  const overallPct = totalConducted ? Math.round((totalAttended / totalConducted) * 1000) / 10 : 0;

  summary.textContent = `${student.name}${student.roll ? " (" + student.roll + ")" : ""} — ${student.subjects.length} subjects, ${overallPct}% overall.`;

  let html = "<table><thead><tr><th>Subject</th><th>Attended</th><th>Conducted</th><th>%</th></tr></thead><tbody>";
  student.subjects.forEach((s) => {
    const pct = s.total ? Math.round((s.attended / s.total) * 1000) / 10 : 0;
    html += `<tr><td>${escapeHtml(s.name)}</td><td>${s.attended}</td><td>${s.total}</td><td>${pct}%</td></tr>`;
  });
  html += "</tbody></table>";
  tableWrap.innerHTML = html;
}

async function confirmImport() {
  if (pendingImportKind === "summary") {
    if (!pendingSummaryStudents) return;
    const select = document.getElementById("importStudentSelect");
    const idx = pendingSummaryStudents.length > 1 ? Number(select.value) : 0;
    const student = pendingSummaryStudents[idx];

    for (const s of student.subjects) {
      const subj = findOrCreateSubjectByName(s.name);
      subj.baseTotal = s.total;
      subj.basePresent = s.attended;
    }
    await saveData(STATE);
    renderAll();

    const result = document.getElementById("importResult");
    result.hidden = false;
    result.className = "feedback";
    result.textContent = `Imported starting hours for ${student.subjects.length} subject${student.subjects.length === 1 ? "" : "s"} from the report.`;

    resetImportUI();
    return;
  }

  if (!pendingImportRows || pendingImportRows.length === 0) return;
  let added = 0;
  let updated = 0;

  for (const row of pendingImportRows) {
    const subj = findOrCreateSubjectByName(row.subjectName);
    const existing = STATE.records.find(
      (r) => r.subjectId === subj.id && r.date === row.date
    );
    if (existing) {
      existing.status = row.status;
      updated++;
    } else {
      STATE.records.push({
        id: uid(),
        subjectId: subj.id,
        date: row.date,
        status: row.status,
        note: "",
      });
      added++;
    }
  }

  await saveData(STATE);
  renderAll();

  const result = document.getElementById("importResult");
  result.hidden = false;
  result.className = "feedback";
  result.textContent = `Imported: ${added} new entries, ${updated} updated.`;

  resetImportUI();
}

function resetImportUI() {
  document.getElementById("importPreview").hidden = true;
  document.getElementById("importStudentPicker").hidden = true;
  pendingImportRows = null;
  pendingSummaryStudents = null;
  pendingImportKind = null;
  document.getElementById("fileInput").value = "";
  document.getElementById("fileDropLabel").textContent = "Choose a file or drop it here";
}

// ---------- Event wiring ----------
function wireEvents() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  document.getElementById("addSubjectBtn").addEventListener("click", () => openSubjectModal(null));
  document.querySelector('[data-action="open-add-subject"]').addEventListener("click", () => openSubjectModal(null));

  // Subject modal
  document.getElementById("subjectModalCancel").addEventListener("click", closeSubjectModal);
  document.getElementById("subjectModal").addEventListener("click", (e) => {
    if (e.target.id === "subjectModal") closeSubjectModal();
  });
  document.getElementById("subjectForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = document.getElementById("subjectNameInput").value.trim();
    const target = Number(document.getElementById("subjectTargetInput").value) || 75;
    const basePresent = Math.max(0, Number(document.getElementById("subjectBasePresentInput").value) || 0);
    const baseTotal = Math.max(0, Number(document.getElementById("subjectBaseTotalInput").value) || 0);
    if (!name) return;

    if (editingSubjectId) {
      const subj = STATE.subjects.find((s) => s.id === editingSubjectId);
      subj.name = name;
      subj.target = target;
      subj.basePresent = basePresent;
      subj.baseTotal = baseTotal;
    } else {
      const dup = STATE.subjects.find((s) => s.name.toLowerCase() === name.toLowerCase());
      if (dup) {
        dup.target = target;
        dup.basePresent = basePresent;
        dup.baseTotal = baseTotal;
      } else {
        STATE.subjects.push({ id: uid(), name, target, basePresent, baseTotal, createdAt: Date.now() });
      }
    }
    await saveData(STATE);
    closeSubjectModal();
    renderAll();
  });
  document.getElementById("subjectModalDelete").addEventListener("click", async () => {
    if (!editingSubjectId) return;
    const subj = STATE.subjects.find((s) => s.id === editingSubjectId);
    const recCount = STATE.records.filter((r) => r.subjectId === editingSubjectId).length;
    const msg = recCount
      ? `Delete "${subj.name}" and its ${recCount} attendance entries? This can't be undone.`
      : `Delete "${subj.name}"?`;
    if (!confirm(msg)) return;
    STATE.subjects = STATE.subjects.filter((s) => s.id !== editingSubjectId);
    STATE.records = STATE.records.filter((r) => r.subjectId !== editingSubjectId);
    await saveData(STATE);
    closeSubjectModal();
    expandedSubjectId = null;
    renderAll();
  });

  // Record modal
  document.querySelectorAll("#recordStatusToggle .status-opt").forEach((btn) => {
    btn.addEventListener("click", () => {
      recordEditStatus = btn.dataset.status;
      document.querySelectorAll("#recordStatusToggle .status-opt").forEach((b) =>
        b.classList.toggle("selected", b.dataset.status === recordEditStatus)
      );
    });
  });
  document.getElementById("recordModalCancel").addEventListener("click", closeRecordModal);
  document.getElementById("recordModal").addEventListener("click", (e) => {
    if (e.target.id === "recordModal") closeRecordModal();
  });
  document.getElementById("recordForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const record = STATE.records.find((r) => r.id === editingRecordId);
    if (!record) return;
    record.date = document.getElementById("recordDateInput").value;
    record.status = recordEditStatus;
    record.note = document.getElementById("recordNoteInput").value.trim();
    await saveData(STATE);
    closeRecordModal();
    renderAll();
  });
  document.getElementById("recordModalDelete").addEventListener("click", async () => {
    if (!editingRecordId) return;
    if (!confirm("Delete this entry?")) return;
    STATE.records = STATE.records.filter((r) => r.id !== editingRecordId);
    await saveData(STATE);
    closeRecordModal();
    renderAll();
  });

  // Mark form
  document.querySelectorAll("#markForm .status-opt").forEach((btn) => {
    btn.addEventListener("click", () => setMarkStatus(btn.dataset.status));
  });
  document.getElementById("markForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const subjectId = document.getElementById("markSubject").value;
    const date = document.getElementById("markDate").value;
    const note = document.getElementById("markNote").value.trim();
    const feedback = document.getElementById("markFeedback");

    if (!subjectId) {
      feedback.hidden = false;
      feedback.className = "feedback error";
      feedback.textContent = "Add a subject first.";
      return;
    }

    const existing = STATE.records.find((r) => r.subjectId === subjectId && r.date === date);
    if (existing) {
      existing.status = markStatus;
      existing.note = note;
    } else {
      STATE.records.push({ id: uid(), subjectId, date, status: markStatus, note });
    }
    await saveData(STATE);
    renderAll();

    feedback.hidden = false;
    feedback.className = "feedback";
    feedback.textContent = existing ? "Entry updated." : "Entry saved.";
    document.getElementById("markNote").value = "";
    setTimeout(() => { feedback.hidden = true; }, 2200);
  });

  // Import
  const fileInput = document.getElementById("fileInput");
  const fileDrop = document.getElementById("fileDrop");
  fileDrop.addEventListener("click", () => fileInput.click());
  fileDrop.addEventListener("dragover", (e) => { e.preventDefault(); fileDrop.classList.add("drag"); });
  fileDrop.addEventListener("dragleave", () => fileDrop.classList.remove("drag"));
  fileDrop.addEventListener("drop", (e) => {
    e.preventDefault();
    fileDrop.classList.remove("drag");
    if (e.dataTransfer.files.length) {
      fileInput.files = e.dataTransfer.files;
      handleImportFile(e.dataTransfer.files[0]);
    }
  });
  fileInput.addEventListener("change", () => {
    if (fileInput.files.length) handleImportFile(fileInput.files[0]);
  });

  document.getElementById("confirmImportBtn").addEventListener("click", confirmImport);
  document.getElementById("cancelImportBtn").addEventListener("click", resetImportUI);
}

function handleImportFile(file) {
  document.getElementById("fileDropLabel").textContent = file.name;
  document.getElementById("importResult").hidden = true;
  const reader = new FileReader();
  reader.onload = (e) => {
    const result = document.getElementById("importResult");
    try {
      const rows = parseWorkbook(e.target.result);

      // Try the consolidated-report (hours/Atten%) layout first.
      const summaryParsed = tryParseSummaryFormat(rows);
      if (summaryParsed) {
        pendingImportKind = "summary";
        pendingSummaryStudents = summaryParsed.students;
        pendingImportRows = null;
        renderSummaryPreview(summaryParsed.students);
        return;
      }

      // Fall back to long/wide day-by-day formats.
      const { parsed, warnings, error } = tryParseImport(rows);
      if (error) {
        result.hidden = false;
        result.className = "feedback error";
        result.textContent = error;
        document.getElementById("importPreview").hidden = true;
        return;
      }
      if (!parsed.length) {
        result.hidden = false;
        result.className = "feedback error";
        result.textContent = "No valid rows found in that sheet.";
        document.getElementById("importPreview").hidden = true;
        return;
      }
      pendingImportKind = "detail";
      pendingImportRows = parsed;
      renderImportPreview(parsed, warnings || []);
    } catch (err) {
      result.hidden = false;
      result.className = "feedback error";
      result.textContent = "Couldn't read that file. Make sure it's a valid .xlsx, .xls, or .csv.";
      console.error(err);
    }
  };
  reader.readAsArrayBuffer(file);
}

// ---------- Init ----------
(async function init() {
  STATE = await loadData();
  document.getElementById("markDate").value = todayStr();
  setMarkStatus("present");
  wireEvents();
  renderAll();
})();
