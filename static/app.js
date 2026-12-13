// ── State ─────────────────────────────────────────────────────────
let subjects = [];
let subjectMap = [];          // [{col, name, color}] — editable source of truth
let allNotes = [];
let currentNoteId = null;
let currentPaperId = null;

// Subject -> colour, rebuilt from the editable subject map (see loadConfig)
let SUBJECT_COLORS = {};

// ── Init ──────────────────────────────────────────────────────────
window.addEventListener("DOMContentLoaded", async () => {
  applyTheme(localStorage.getItem("theme") || "light");
  document.addEventListener("keydown", marksKeyNav);
  await loadConfig();
  checkOllama();
  const hv = (location.hash || "").replace("#", "");
  showView(document.getElementById("view-" + hv) ? hv : "dashboard");
  pollSyncStatus();
});

// ── Light / dark theme ────────────────────────────────────────────
function applyTheme(t) {
  document.documentElement.setAttribute("data-theme", t);
  const btn = document.getElementById("theme-btn");
  if (btn) btn.textContent = t === "dark" ? "☀ Light" : "🌙 Dark";
}
function toggleTheme() {
  const cur = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
  const next = cur === "dark" ? "light" : "dark";
  localStorage.setItem("theme", next);
  applyTheme(next);
}

async function loadConfig() {
  // The editable subject map is the source of truth for names + colours.
  const sc = await api("/api/subjects-config");
  applySubjectMap(sc.subjects || []);
}

function applySubjectMap(map) {
  subjectMap = map;
  subjects = subjectMap.map(s => ({ name: s.name, color: s.color, col: s.col }));
  SUBJECT_COLORS = {};
  subjects.forEach(s => { SUBJECT_COLORS[s.name] = s.color; });
  populateSubjectSelects();
}

function populateSubjectSelects() {
  const selects = [
    "notes-subject-filter", "analysis-subject", "af-subject",
    "timer-subject", "log-subject", "history-subject-filter", "edit-subject",
  ];
  selects.forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    const prev = el.value;
    // keep any placeholder option (value=""), drop previously-added subjects
    [...el.options].forEach(o => { if (o.value !== "") el.removeChild(o); });
    subjects.forEach(s => {
      const opt = document.createElement("option");
      opt.value = s.name;
      opt.textContent = s.name;
      el.appendChild(opt);
    });
    if ([...el.options].some(o => o.value === prev)) el.value = prev;
  });
}

// ── Navigation ────────────────────────────────────────────────────
function showView(name) {
  document.querySelectorAll(".view").forEach(v => v.classList.add("hidden"));
  document.querySelectorAll(".nav-btn").forEach(b => b.classList.remove("active"));
  document.getElementById(`view-${name}`)?.classList.remove("hidden");
  document.querySelector(`[data-view="${name}"]`)?.classList.add("active");
  window._currentView = name;

  const loaders = {
    dashboard: loadDashboard,
    notes: loadNotes,
    analysis: loadAnalysis,
    plan: loadPlan,
    assessments: loadAssessments,
    goals: loadGoals,
    timer: loadTimerView,
    trackers: loadTrackerTabs,
    marks: loadMarks,
    errorlog: loadErrorLog,
  };
  loaders[name]?.();
}

const TRACKER_LOGGER_VERSION = "2026-07-04-marks-pct";

// Known subjects (keyed by stable CSV column) -> their bespoke syllabus logger.
const COL_TO_LOGGER = { math_ext1: "ext1", math_ext2: "ext2", physics: "physics", english: "english", economics: "economics" };

// Resolve a subject to its tracker page spec (bespoke if available, else the generic editable one)
function trackerForSubject(s) {
  const bespoke = COL_TO_LOGGER[s.col];
  if (bespoke) return `${bespoke}.html`;
  const slug = (s.col || s.name).toLowerCase().replace(/[^a-z0-9_]/g, "_") || "subject";
  return `generic.html?subject=${encodeURIComponent(slug)}&name=${encodeURIComponent(s.name)}`;
}

// Build the tab bar from the user's subjects, then show one
function loadTrackerTabs() {
  const host = document.getElementById("tracker-tabs");
  if (!host) return;
  if (!subjects.length) { host.innerHTML = `<span class="text-xs text-gray-500">No subjects — add some in the Dashboard.</span>`; return; }
  host.innerHTML = subjects.map(s => {
    const spec = trackerForSubject(s);
    return `<button class="tracker-tab btn-secondary text-xs" data-spec="${spec.replace(/"/g, "&quot;")}">${_esc(s.name)}</button>`;
  }).join("");
  const specs = subjects.map(trackerForSubject);
  const current = specs.includes(window._currentTracker) ? window._currentTracker : specs[0];
  loadTracker(current);
}

function loadTracker(spec) {
  window._currentTracker = spec;
  const frame = document.getElementById("tracker-frame");
  const sep = spec.includes("?") ? "&" : "?";
  const desiredSrc = `/static/loggers/${spec}${sep}v=${TRACKER_LOGGER_VERSION}`;
  if (frame && frame.getAttribute("src") !== desiredSrc) frame.src = desiredSrc;
  document.querySelectorAll(".tracker-tab").forEach(b => {
    const active = b.dataset.spec === spec;
    b.classList.toggle("btn-primary", active);
    b.classList.toggle("btn-secondary", !active);
  });
}
window.loadTracker = loadTracker;

// Event delegation as a safety net (works even if inline onclick is stripped)
document.addEventListener("click", (e) => {
  const btn = e.target.closest(".tracker-tab");
  if (btn && btn.dataset.spec) loadTracker(btn.dataset.spec);
});

// ── API ───────────────────────────────────────────────────────────
async function api(path, method = "GET", body = null) {
  const opts = { method, headers: {} };
  if (body) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}`);
  return res.json();
}

// Whole-day difference between a "YYYY-MM-DD" date and today, using local
// calendar days throughout — avoids UTC-vs-local drift from `new Date(dateStr)`.
function daysUntil(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const target = new Date(y, m - 1, d);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((target - today) / 86400000);
}

// ── Ollama Status ─────────────────────────────────────────────────
async function checkOllama() {
  try {
    const status = await api("/api/ollama/status");
    const el = document.getElementById("ollama-badge");
    if (status.online) {
      el.className = "text-xs mt-1 text-green-400";
      el.textContent = "● LM Studio online";
    } else {
      el.className = "text-xs mt-1 text-red-400";
      el.textContent = "● LM Studio offline";
    }
  } catch {}
}

// ── Sync ──────────────────────────────────────────────────────────
async function syncNotes() {
  const btn = document.getElementById("sync-btn");
  btn.textContent = "Syncing...";
  btn.disabled = true;
  await api("/api/sync", "POST");
  pollSyncStatus();
}

function pollSyncStatus() {
  const statusEl = document.getElementById("sync-status");
  const btn = document.getElementById("sync-btn");
  const interval = setInterval(async () => {
    try {
      const s = await api("/api/sync/status");
      if (s.running) {
        statusEl.textContent = s.progress;
      } else {
        clearInterval(interval);
        btn.textContent = "Sync Notes";
        btn.disabled = false;
        if (s.progress === "done") {
          statusEl.textContent = `+${s.added} new, ${s.updated} updated`;
          showSyncResults(s);
        } else if (s.last_run) {
          statusEl.textContent = `Last synced ${new Date(s.last_run).toLocaleTimeString()}`;
        }
      }
    } catch {
      clearInterval(interval);
    }
  }, 1500);
}

function showSyncResults(s) {
  const panel = document.getElementById("sync-results-panel");
  if (!panel) return;
  const folders = s.folders || {};
  const rows = Object.entries(folders).map(([subject, info]) => {
    if (info.error) return `<tr><td class="py-1 pr-4 text-gray-300">${subject}</td><td colspan="3" class="text-red-400 text-xs">${info.error}</td></tr>`;
    return `<tr>
      <td class="py-1 pr-4 text-gray-200 font-medium">${subject}</td>
      <td class="pr-4 text-gray-400 text-right">${info.total}</td>
      <td class="pr-4 text-green-400 text-right">+${info.added}</td>
      <td class="text-yellow-400 text-right">${info.updated > 0 ? `~${info.updated}` : "—"}</td>
    </tr>`;
  }).join("");

  const unprocessed = Object.values(folders).reduce((sum, f) => sum + (f.added || 0) + (f.updated || 0), 0);

  panel.innerHTML = `
    <div class="border border-gray-700 rounded-xl p-4 mt-3 bg-gray-900 text-sm">
      <p class="font-semibold text-black mb-3">Sync complete</p>
      <table class="w-full mb-4">
        <thead><tr class="text-xs text-gray-500"><th class="text-left pr-4 pb-1">Subject</th><th class="text-right pr-4 pb-1">Total</th><th class="text-right pr-4 pb-1">New</th><th class="text-right pb-1">Updated</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      ${unprocessed > 0 ? `
        <div class="border-t border-gray-700 pt-3">
          <p class="text-gray-300 mb-2">${unprocessed} notes need AI classification.</p>
          <p class="text-xs text-gray-500 mb-3">AI will read each note and mark it as a <em>class note</em> or <em>practice paper</em>.</p>
          <div class="flex gap-2">
            <button onclick="startAiClassification()" id="ai-classify-btn" class="btn-primary text-xs">Run AI Classification</button>
            <button onclick="document.getElementById('sync-results-panel').innerHTML=''" class="btn-secondary text-xs">Skip for now</button>
          </div>
          <div id="ai-progress" class="mt-3 hidden">
            <div class="flex items-center gap-2 mb-1">
              <div class="w-2 h-2 rounded-full bg-indigo-400 animate-pulse"></div>
              <p id="ai-progress-text" class="text-xs text-gray-400"></p>
            </div>
            <div class="bg-gray-700 rounded-full h-1.5 mt-1">
              <div id="ai-progress-bar" class="h-1.5 rounded-full bg-indigo-500 transition-all" style="width:0%"></div>
            </div>
            <pre id="ai-live-output" class="mt-3 p-2 bg-gray-950 border border-gray-700 rounded text-[11px] text-gray-300 whitespace-pre-wrap font-mono max-h-48 overflow-auto" style="min-height:80px"></pre>
          </div>
        </div>` : `<p class="text-gray-500 text-xs">All notes already processed.</p>`}
    </div>`;
  panel.classList.remove("hidden");
}

async function startAiClassification() {
  const btn = document.getElementById("ai-classify-btn");
  btn.disabled = true;
  btn.textContent = "Running...";
  document.getElementById("ai-progress").classList.remove("hidden");
  await api("/api/ai/classify-all", "POST");
  pollAiStatus();
}

function pollAiStatus() {
  const interval = setInterval(async () => {
    try {
      const s = await api("/api/ai/status");
      const text = document.getElementById("ai-progress-text");
      const bar = document.getElementById("ai-progress-bar");
      const live = document.getElementById("ai-live-output");
      if (text) text.textContent = s.progress;
      if (bar && s.total > 0) bar.style.width = `${Math.round(s.done / s.total * 100)}%`;
      if (live) {
        const out = s.current_output || "";
        if (live.textContent !== out) {
          live.textContent = out;
          live.scrollTop = live.scrollHeight;
        }
      }
      if (!s.running) {
        clearInterval(interval);
        const btn = document.getElementById("ai-classify-btn");
        if (btn) { btn.textContent = "Done!"; }
        if (bar) bar.style.width = "100%";
        if (s.errors && s.errors.length > 0 && text) {
          text.textContent = `Done with ${s.errors.length} error(s): ${s.errors[0]}`;
          text.style.color = "#f87171";
        }
        loadSubjectCards();
      }
    } catch { clearInterval(interval); }
  }, 500);
}

// ── Dashboard ─────────────────────────────────────────────────────
async function loadDashboard() {
  renderSubjectsEditor();
  await Promise.all([loadDashPlan(), loadDashAssessments(), loadSubjectCards()]);
}

// ── Subjects editor ───────────────────────────────────────────────
let _subjEdit = [];

function renderSubjectsEditor() {
  if (!document.getElementById("subjects-table")) return;
  _subjEdit = subjectMap.map(s => ({ ...s }));
  drawSubjectsTable();
}

function drawSubjectsTable() {
  const tbl = document.getElementById("subjects-table");
  if (!tbl) return;
  const esc = v => String(v == null ? "" : v).replace(/"/g, "&quot;");
  let html = `<tr><th class="rowlabel">CSV Column</th><th class="rowlabel">Subject Name</th><th>Colour</th><th></th></tr>`;
  html += _subjEdit.map((s, i) => `<tr>
    <td><input class="marks-cell" style="text-align:left" value="${esc(s.col)}" oninput="subjEditField(${i},'col',this.value)" placeholder="e.g. math_ext1"></td>
    <td><input class="marks-cell" style="text-align:left" value="${esc(s.name)}" oninput="subjEditField(${i},'name',this.value)" placeholder="e.g. Math Ext 1"></td>
    <td style="text-align:center"><input type="color" value="${esc(s.color || '#8c9ae0')}" oninput="subjEditField(${i},'color',this.value)" style="width:36px;height:24px;padding:0;border:1px solid var(--line);background:none;cursor:pointer"></td>
    <td style="text-align:center"><button onclick="subjDelRow(${i})" class="text-gray-600 hover:text-red-500" title="Remove">✕</button></td>
  </tr>`).join("");
  tbl.innerHTML = html;
}

function subjEditField(i, field, val) { if (_subjEdit[i]) _subjEdit[i][field] = val; }
function subjAddRow() { _subjEdit.push({ col: "", name: "", color: "#8c9ae0" }); drawSubjectsTable(); }
function subjDelRow(i) { _subjEdit.splice(i, 1); drawSubjectsTable(); }

async function subjDetectColumns() {
  try {
    const res = await api("/api/csv-columns");
    const cols = res.columns || [];
    const colSet = new Set(cols);
    // keep manual subjects (no column) and columns still in the CSV; drop stale ones
    const kept = _subjEdit.filter(s => !s.col || colSet.has(s.col));
    const removed = _subjEdit.length - kept.length;
    const have = new Set(kept.map(s => s.col).filter(Boolean));
    let added = 0;
    cols.forEach(c => {
      if (!have.has(c)) {
        kept.push({ col: c, name: c.replace(/_/g, " ").replace(/\b\w/g, m => m.toUpperCase()), color: "#8c9ae0" });
        added++;
      }
    });
    _subjEdit = kept;
    drawSubjectsTable();
    showToast(`Synced to CSV — ${added} added, ${removed} removed (Save to apply)`);
  } catch (e) { alert("Could not read CSV columns: " + e.message); }
}

async function saveSubjects() {
  const btn = document.getElementById("subj-save-btn");
  const orig = btn.textContent;
  btn.disabled = true; btn.textContent = "Saving...";
  try {
    const items = _subjEdit.filter(s => (s.name || "").trim());
    const res = await api("/api/subjects-config", "PUT", { subjects: items });
    const sc = await api("/api/subjects-config");
    applySubjectMap(sc.subjects || []);
    renderSubjectsEditor();
    loadSubjectCards();
    // refresh whatever subject-displaying view is open so renamed subjects show at once
    if (window._currentView === "timer") loadTimerView();
    else if (window._currentView === "marks") loadMarks();
    else if (window._currentView === "trackers") loadTrackerTabs();
    showToast(res.renamed ? `Saved — migrated ${res.renamed} renamed subject(s)` : "Subjects saved");
  } catch (e) {
    alert("Error: " + e.message);
  } finally {
    btn.disabled = false; btn.textContent = orig;
  }
}

async function loadDashPlan() {
  const el = document.getElementById("dash-plan");
  try {
    const data = await api("/api/study-plan");
    if (data.message) {
      el.innerHTML = `<p class="text-gray-500">${data.message}</p>
        <button onclick="generatePlan()" class="btn-primary mt-3 text-xs">Generate Plan</button>`;
      return;
    }
    const plan = data.plan;
    const today = plan?.days?.[0];
    if (!today) { el.textContent = "No sessions today."; return; }
    el.innerHTML = `
      <p class="text-xs text-gray-500 mb-3">${plan.week_summary || ""}</p>
      <div class="space-y-2">
        ${today.sessions?.map(s => `
          <div class="flex items-start gap-3 p-2 bg-gray-800 rounded-lg">
            <div class="w-2 h-2 rounded-full mt-1.5 shrink-0" style="background:${SUBJECT_COLORS[s.subject] || '#6366f1'}"></div>
            <div>
              <p class="font-medium text-sm">${s.subject} — ${s.topic}</p>
              <p class="text-xs text-gray-400">${s.activity} · ${s.duration_mins}min</p>
              <p class="text-xs text-gray-500 italic">${s.reason}</p>
            </div>
          </div>`).join("") || "<p class='text-gray-500'>No sessions.</p>"}
      </div>`;
  } catch (e) {
    el.textContent = "Could not load plan.";
  }
}

async function loadDashAssessments() {
  const el = document.getElementById("dash-assessments");
  try {
    const assessments = await api("/api/assessments");
    const upcoming = assessments
      .filter(a => daysUntil(a.date) >= 0)
      .slice(0, 5);
    if (!upcoming.length) { el.textContent = "No upcoming assessments."; return; }
    el.innerHTML = upcoming.map(a => {
      const days = daysUntil(a.date);
      const urgency = days <= 7 ? "text-red-400" : days <= 14 ? "text-yellow-400" : "text-gray-400";
      return `<div class="flex items-center justify-between">
        <div>
          <p class="text-sm font-medium">${a.title}</p>
          <p class="text-xs text-gray-500">${a.subject} · ${a.type}</p>
        </div>
        <span class="text-xs font-medium ${urgency}">${days}d</span>
      </div>`;
    }).join("");
  } catch {}
}

async function loadSubjectCards() {
  const el = document.getElementById("subject-cards");
  try {
    const subjectData = await api("/api/subjects");
    el.innerHTML = subjectData.map(s => `
      <div class="card cursor-pointer hover:border-gray-600 transition" onclick="showView('notes'); document.getElementById('notes-subject-filter').value='${s.name}'; loadNotes()">
        <div class="w-3 h-3 rounded-full mb-3" style="background:${s.color}"></div>
        <p class="font-semibold text-sm">${s.name}</p>
        <p class="text-xs text-gray-500 mt-1">${s.note_count} notes</p>
        ${s.avg_score != null ? `
          <div class="mt-2">
            <div class="flex justify-between text-xs text-gray-500 mb-1">
              <span>Avg score</span><span>${Math.round(s.avg_score)}%</span>
            </div>
            <div class="bg-gray-700 rounded-full h-1.5">
              <div class="h-1.5 rounded-full" style="width:${s.avg_score}%;background:${s.color}"></div>
            </div>
          </div>` : ""}
      </div>`).join("");
  } catch {}
}

// ── Notes ─────────────────────────────────────────────────────────
async function loadNotes() {
  const subject = document.getElementById("notes-subject-filter").value;
  const el = document.getElementById("notes-list");
  el.innerHTML = `<p class="text-gray-500 text-sm">Loading...</p>`;
  try {
    const url = subject ? `/api/subjects/${encodeURIComponent(subject)}/notes` : "/api/subjects/all/notes";
    let notes = [];
    if (subject) {
      notes = await api(`/api/subjects/${encodeURIComponent(subject)}/notes`);
    } else {
      const allSubs = await api("/api/subjects");
      const results = await Promise.all(allSubs.map(s => api(`/api/subjects/${encodeURIComponent(s.name)}/notes`).then(n => n.map(note => ({...note, subject: s.name})))));
      notes = results.flat();
    }
    allNotes = notes;
    renderNotes(notes);
  } catch (e) {
    el.innerHTML = `<p class="text-red-400 text-sm">Error loading notes: ${e.message}</p>`;
  }
}

function filterNotes() {
  const type = document.getElementById("notes-type-filter").value;
  const filtered = type ? allNotes.filter(n => n.note_type === type) : allNotes;
  renderNotes(filtered);
}

function renderNotes(notes) {
  const el = document.getElementById("notes-list");
  if (!notes.length) { el.innerHTML = `<p class="text-gray-500 text-sm">No notes found. Sync from Apple Notes first.</p>`; return; }
  el.innerHTML = notes.map(n => {
    const color = SUBJECT_COLORS[n.subject] || "#6366f1";
    const typeBadge = n.note_type === "practice_paper"
      ? `<span class="badge" style="background:#4c1d95;color:#c4b5fd">Paper</span>`
      : n.note_type === "class_note"
      ? `<span class="badge" style="background:#1f2937;color:#9ca3af">Note</span>`
      : `<span class="badge" style="background:#1f2937;color:#6b7280">Unclassified</span>`;

    const summaryLines = (n.summary || "").split("\n").filter(l => l.trim());
    const hasSummary = summaryLines.length > 0;
    const summaryHtml = hasSummary
      ? `<div id="summary-${n.id}" class="hidden mt-3 pt-3 border-t border-gray-700 space-y-1">
           ${summaryLines.map(l => `<p class="text-xs text-gray-400">${l}</p>`).join("")}
           <div class="flex gap-2 mt-3">
             <button onclick="event.stopPropagation();openNote(${n.id})" class="text-xs text-indigo-400 hover:text-indigo-300">Open full note →</button>
           </div>
         </div>`
      : "";

    return `<div class="note-row flex-col items-stretch" onclick="toggleSummary(${n.id}, event)">
      <div class="flex items-center gap-3 w-full">
        <div class="w-2 h-2 rounded-full shrink-0" style="background:${color}"></div>
        <div class="flex-1 min-w-0">
          <p class="text-sm font-medium truncate">${n.title}</p>
          <p class="text-xs text-gray-500">${n.subject || ""}${hasSummary ? " · click to expand" : ""}</p>
        </div>
        ${typeBadge}
        ${hasSummary ? `<span id="chevron-${n.id}" class="text-gray-500 text-xs">▼</span>` : ""}
      </div>
      ${summaryHtml}
    </div>`;
  }).join("");
}

function toggleSummary(noteId, event) {
  if (event.target.tagName === "BUTTON") return;
  const el = document.getElementById(`summary-${noteId}`);
  const chevron = document.getElementById(`chevron-${noteId}`);
  if (!el) { openNote(noteId); return; }
  const hidden = el.classList.toggle("hidden");
  if (chevron) chevron.textContent = hidden ? "▼" : "▲";
}

async function openNote(noteId) {
  currentNoteId = noteId;
  try {
    const note = await api(`/api/notes/${noteId}`);
    document.getElementById("modal-title").textContent = note.title;
    const summaryBlock = note.summary
      ? `\n── AI SUMMARY ──────────────────────\n${note.summary}\n────────────────────────────────────\n\n`
      : "";
    document.getElementById("tab-content-plain").textContent = summaryBlock + (note.plain_text || "(image-only note — no plain text)");
    document.getElementById("tab-content-latex").textContent = note.latex_content || "(not converted yet — click → LaTeX)";

    const markBtn = document.getElementById("modal-mark-btn");
    if (note.note_type === "practice_paper") {
      markBtn.classList.remove("hidden");
      const papers = await api(`/api/papers?subject=${encodeURIComponent(note.subject || "")}`);
      const paper = papers.find(p => p.note_id === noteId);
      currentPaperId = paper?.id || null;
      if (paper) {
        renderMarkingResults(paper);
      }
    } else {
      markBtn.classList.add("hidden");
      currentPaperId = null;
    }

    document.getElementById("note-preview-frame").src = `/api/notes/${noteId}/preview`;
    switchTab("preview");
    document.getElementById("note-modal").classList.remove("hidden");
  } catch (e) {
    alert(`Error: ${e.message}`);
  }
}

function renderMarkingResults(paper) {
  const el = document.getElementById("tab-content-marking");
  if (!paper.obtained_marks && !paper.total_marks) {
    el.innerHTML = `<p class="text-gray-500 text-sm">Click "Mark Paper" to run AI marking.</p>`;
    return;
  }
  const pct = paper.percentage || 0;
  const color = pct >= 70 ? "#10b981" : pct >= 50 ? "#f59e0b" : "#ef4444";
  el.innerHTML = `
    <div class="mb-4 p-4 bg-gray-800 rounded-xl">
      <div class="flex items-center gap-4">
        <div class="text-3xl font-bold" style="color:${color}">${pct}%</div>
        <div>
          <p class="text-sm font-medium">${paper.obtained_marks}/${paper.total_marks} marks</p>
          <p class="text-xs text-gray-400">${paper.ai_summary || ""}</p>
        </div>
      </div>
    </div>
    <div class="space-y-3" id="questions-list">Loading questions...</div>`;
  loadQuestions(paper.id);
}

async function loadQuestions(paperId) {
  const el = document.getElementById("questions-list");
  if (!el) return;
  try {
    const paper = await api(`/api/papers/${paperId}`);
    el.innerHTML = paper.questions?.map(q => {
      const correct = q.marks_obtained >= q.marks_available;
      const partial = q.marks_obtained > 0 && !correct;
      const icon = correct ? "✓" : partial ? "~" : "✗";
      const iconColor = correct ? "text-green-400" : partial ? "text-yellow-400" : "text-red-400";
      return `<div class="p-3 bg-gray-800 rounded-lg">
        <div class="flex items-start gap-3">
          <span class="font-bold ${iconColor} text-lg shrink-0">${icon}</span>
          <div class="flex-1">
            <p class="text-xs text-gray-400 mb-1">Q${q.question_number} · ${q.topic} · ${q.marks_obtained}/${q.marks_available} marks</p>
            <p class="text-sm mb-1">${q.question_text}</p>
            <p class="text-sm text-gray-400">Your answer: ${q.student_answer}</p>
            ${!correct ? `<p class="text-sm text-green-400">Correct: ${q.correct_answer}</p>` : ""}
            ${q.feedback ? `<p class="text-xs text-yellow-300 mt-1 italic">${q.feedback}</p>` : ""}
          </div>
        </div>
      </div>`;
    }).join("") || "<p class='text-gray-500'>No questions found.</p>";
  } catch {}
}

function closeModal() {
  document.getElementById("note-modal").classList.add("hidden");
}

function switchTab(name) {
  ["preview", "plain", "latex", "marking"].forEach(t => {
    document.getElementById(`tab-content-${t}`).classList.toggle("hidden", t !== name);
    document.getElementById(`tab-${t}`)?.classList.toggle("active", t === name);
  });
}

async function classifyNote() {
  if (!currentNoteId) return;
  const btn = document.getElementById("modal-classify-btn");
  btn.textContent = "Classifying...";
  btn.disabled = true;
  try {
    const res = await api(`/api/notes/${currentNoteId}/classify`, "POST");
    alert(`Classified as: ${res.note_type}`);
    openNote(currentNoteId);
  } catch (e) {
    alert(`Error: ${e.message}`);
  } finally {
    btn.textContent = "Classify";
    btn.disabled = false;
  }
}

async function convertLatex() {
  if (!currentNoteId) return;
  const btn = document.getElementById("modal-latex-btn");
  btn.textContent = "Converting...";
  btn.disabled = true;
  try {
    await api(`/api/notes/${currentNoteId}/convert-latex`, "POST");
    alert("LaTeX conversion started — check back in ~30s");
  } catch (e) {
    alert(`Error: ${e.message}`);
  } finally {
    btn.textContent = "→ LaTeX";
    btn.disabled = false;
  }
}

async function markPaper() {
  if (!currentPaperId) { alert("No paper record found. Classify note first."); return; }
  const btn = document.getElementById("modal-mark-btn");
  btn.textContent = "Marking...";
  btn.disabled = true;
  try {
    await api(`/api/papers/${currentPaperId}/mark`, "POST");
    alert("Marking started — check back in ~60s");
    switchTab("marking");
  } catch (e) {
    alert(`Error: ${e.message}`);
  } finally {
    btn.textContent = "Mark Paper";
    btn.disabled = false;
  }
}

// ── Analysis ──────────────────────────────────────────────────────
async function loadAnalysis() {
  const subject = document.getElementById("analysis-subject").value;
  const el = document.getElementById("analysis-content");
  el.innerHTML = `<p class="text-gray-500 text-sm">Analysing with Mistral... (may take a moment)</p>`;
  try {
    const url = subject ? `/api/analysis/weaknesses?subject=${encodeURIComponent(subject)}` : "/api/analysis/weaknesses";
    const data = await api(url);
    if (data.message) { el.innerHTML = `<p class="text-gray-400">${data.message}</p>`; return; }
    if (data.error) { el.innerHTML = `<p class="text-red-400">Error: ${data.error}</p>`; return; }

    const weakTopics = data.weak_topics || [];
    const strongTopics = data.strong_topics || [];
    const priority = data.priority_focus || [];

    el.innerHTML = `
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div class="card">
          <h3 class="section-title">Priority Focus Areas</h3>
          <div class="space-y-2">
            ${priority.map((t, i) => `
              <div class="flex items-center gap-3 p-2 bg-gray-800 rounded-lg">
                <span class="text-lg font-bold text-indigo-400">${i + 1}</span>
                <p class="text-sm font-medium">${t}</p>
              </div>`).join("") || "<p class='text-gray-500 text-sm'>No data yet.</p>"}
          </div>
          <p class="text-xs text-gray-500 mt-4 italic">${data.insight || ""}</p>
        </div>

        <div class="card">
          <h3 class="section-title">Weak Topics</h3>
          <div class="space-y-2">
            ${weakTopics.map(t => `
              <div>
                <div class="flex justify-between text-xs mb-1">
                  <span class="text-gray-300">${t.topic}</span>
                  <span class="text-red-400">${t.average_score}%</span>
                </div>
                <div class="bg-gray-700 rounded-full h-1.5">
                  <div class="h-1.5 rounded-full bg-red-500" style="width:${t.average_score}%"></div>
                </div>
              </div>`).join("") || "<p class='text-gray-500 text-sm'>No weak topics found.</p>"}
          </div>
        </div>

        <div class="card">
          <h3 class="section-title">Strong Topics</h3>
          <div class="space-y-2">
            ${strongTopics.map(t => `
              <div>
                <div class="flex justify-between text-xs mb-1">
                  <span class="text-gray-300">${t.topic}</span>
                  <span class="text-green-400">${t.average_score}%</span>
                </div>
                <div class="bg-gray-700 rounded-full h-1.5">
                  <div class="h-1.5 rounded-full bg-green-500" style="width:${t.average_score}%"></div>
                </div>
              </div>`).join("") || "<p class='text-gray-500 text-sm'>No data yet.</p>"}
          </div>
        </div>
      </div>`;
  } catch (e) {
    el.innerHTML = `<p class="text-red-400 text-sm">Error: ${e.message}</p>`;
  }
}

// ── Study Plan ────────────────────────────────────────────────────
async function loadPlan() {
  const el = document.getElementById("plan-content");
  el.innerHTML = `<p class="text-gray-500 text-sm">Loading...</p>`;
  try {
    const data = await api("/api/study-plan");
    if (data.message) {
      el.innerHTML = `<p class="text-gray-400">${data.message}</p>`;
      return;
    }
    renderPlan(data);
  } catch (e) {
    el.innerHTML = `<p class="text-red-400 text-sm">Error: ${e.message}</p>`;
  }
}

function renderAlgorithm(allocs) {
  if (!allocs || !allocs.length) return "";
  const rows = allocs.map(a => {
    const color = SUBJECT_COLORS[a.subject] || "#6366f1";
    const behindBadge = a.behind_curve > 1
      ? `<span style="color:#f87171;font-size:0.7rem">↓ ${a.behind_curve}pts below curve</span>`
      : `<span style="color:#34d399;font-size:0.7rem">✓ on curve</span>`;
    const typeLabel = a.type_weight > 1
      ? `<span style="color:#fbbf24;font-size:0.7rem">exam ×${a.type_weight}</span>`
      : `<span style="color:#94a3b8;font-size:0.7rem">task ×${a.type_weight}</span>`;
    const barPct = Math.min(100, Math.round(a.mins / 120 * 100));
    return `
      <div class="p-3 bg-gray-900 rounded-lg border border-gray-700">
        <div class="flex items-center justify-between mb-2">
          <span class="font-medium text-sm" style="color:${color}">${a.subject}</span>
          <span class="text-xs text-gray-300 font-mono">${a.mins}min/day</span>
        </div>
        <div class="flex gap-3 text-xs text-gray-400 mb-2 flex-wrap">
          <span>${a.current?.toFixed(0) ?? "?"}% → ${a.target?.toFixed(0) ?? "?"}% (gap ${a.gap}pts)</span>
          <span>·</span>
          <span>${a.days_remaining}d to assessment</span>
          <span>·</span>
          <span>${a.hours_studied}h studied</span>
          <span>·</span>
          ${typeLabel}
          <span>·</span>
          ${behindBadge}
        </div>
        <div class="text-xs text-gray-600 mb-2">
          log curve expects ${a.log_expected_score}% · urgency ${(a.urgency * 1000).toFixed(2)} · priority ${a.priority?.toFixed(5) ?? "?"}
        </div>
        <div class="bg-gray-700 rounded-full h-1">
          <div class="h-1 rounded-full" style="width:${barPct}%;background:${color}"></div>
        </div>
      </div>`;
  }).join("");

  return `
    <div class="mt-8">
      <h3 class="font-bold text-sm text-gray-400 uppercase tracking-wider mb-3">Priority Algorithm</h3>
      <p class="text-xs text-gray-500 mb-4">
        priority = (gap/100) × (1/days) × type_weight × (1 + behind_curve/50)
        &nbsp;·&nbsp; log curve: expected = current + gap × ln(h+1) / ln(41)
      </p>
      <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">${rows}</div>
    </div>`;
}

function renderPlan(data) {
  const el = document.getElementById("plan-content");
  const plan = data.plan || data;
  const generatedAt = data.generated_at ? `Generated ${new Date(data.generated_at).toLocaleString()}` : "";
  const rem = plan._reminders;

  if (plan.error) {
    el.innerHTML = `<p class="text-red-400">${plan.error}</p>`;
    return;
  }

  const urgent = plan.urgent_flags || [];
  const days = plan.days || [];

  const remBadge = rem
    ? rem.ok
      ? `<span style="background:#14532d;color:#86efac;padding:2px 10px;border-radius:9999px;font-size:0.75rem;margin-left:8px">● ${rem.count} tasks → Reminders</span>`
      : `<span style="background:#3b0764;color:#e9d5ff;padding:2px 10px;border-radius:9999px;font-size:0.75rem;margin-left:8px" title="${rem.message}">Reminders: failed</span>`
    : "";

  el.innerHTML = `
    ${urgent.length ? `<div class="bg-red-900/30 border border-red-700 rounded-xl p-4 mb-6">
      <p class="text-red-300 font-medium text-sm mb-2">⚠ Urgent</p>
      ${urgent.map(f => `<p class="text-sm text-red-200">• ${f}</p>`).join("")}
    </div>` : ""}
    <div class="flex items-center gap-2 mb-6 flex-wrap">
      <p class="text-gray-400 text-sm">${plan.week_summary || ""}</p>
      <span class="text-gray-600 text-xs">${generatedAt}</span>
      ${remBadge}
    </div>
    <div class="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-4">
      ${days.map(day => {
        const isBusy = day.available_mins === 0;
        const calNote = day.calendar_note || "";
        return `
        <div class="card">
          <div class="flex items-center justify-between mb-2">
            <h3 class="font-bold">${day.day}</h3>
            ${day.date ? `<span class="text-xs text-gray-500">${day.date}</span>` : ""}
          </div>
          ${calNote ? `<p class="text-xs mb-3 ${isBusy ? 'text-red-400' : 'text-yellow-400'}">📅 ${calNote}</p>` : ""}
          <div class="space-y-3">
            ${isBusy
              ? "<p class='text-gray-500 text-xs'>No study time available</p>"
              : (day.sessions || []).map(s => `
              <div class="p-3 bg-gray-800 rounded-lg border-l-2" style="border-color:${SUBJECT_COLORS[s.subject] || '#6366f1'}">
                <div class="flex items-center justify-between mb-1">
                  <p class="text-sm font-medium">${s.subject}</p>
                  <span class="text-xs text-gray-400">${s.duration_mins}min</span>
                </div>
                <p class="text-xs text-gray-300">${s.topic}</p>
                <p class="text-xs text-gray-500 mt-1">${s.activity}</p>
              </div>`).join("") || "<p class='text-gray-500 text-xs'>Rest day</p>"}
          </div>
        </div>`;
      }).join("")}
    </div>
    ${renderAlgorithm(plan._algorithm)}`;
}

async function generatePlan() {
  const btn = document.getElementById("gen-plan-btn");
  btn.textContent = "Generating...";
  btn.disabled = true;
  document.getElementById("plan-content").innerHTML = `<p class="text-gray-400 text-sm">Building your study plan with Mistral...</p>`;
  try {
    await api("/api/study-plan/generate", "POST");
    // Poll for completion
    let attempts = 0;
    const poll = setInterval(async () => {
      attempts++;
      try {
        const data = await api("/api/study-plan");
        if (!data.message) {
          clearInterval(poll);
          renderPlan(data);
          btn.textContent = "Generate New Plan";
          btn.disabled = false;
        }
      } catch {}
      if (attempts > 40) { clearInterval(poll); btn.textContent = "Generate New Plan"; btn.disabled = false; }
    }, 3000);
  } catch (e) {
    alert(`Error: ${e.message}`);
    btn.textContent = "Generate New Plan";
    btn.disabled = false;
  }
}

// ── Assessments ───────────────────────────────────────────────────
async function syncHomework() {
  const btn = document.getElementById("hw-sync-btn");
  btn.textContent = "Syncing...";
  btn.disabled = true;
  try {
    const res = await api("/api/homework/sync", "POST");
    showToast(`${res.added} HW items synced (${res.no_date} without due dates)`);
    loadHomework();
  } catch (e) {
    alert(`Error: ${e.message}`);
  } finally {
    btn.textContent = "Sync HW from Reminders";
    btn.disabled = false;
  }
}

async function loadHomework() {
  const panel = document.getElementById("homework-panel");
  const list = document.getElementById("homework-list");
  const count = document.getElementById("hw-count");
  try {
    const items = await api("/api/homework");
    if (!items.length) { panel.classList.add("hidden"); return; }
    panel.classList.remove("hidden");
    const pending = items.filter(h => !h.is_completed);
    count.textContent = `${pending.length} pending`;
    list.innerHTML = items.map(h => {
      const color = SUBJECT_COLORS[h.subject] || "#6366f1";
      const done = h.is_completed;
      let dueLine = "";
      if (h.due_date) {
        const days = daysUntil(h.due_date);
        const cls = done ? "text-gray-600" : days < 0 ? "text-red-400 font-bold" : days <= 3 ? "text-orange-400" : "text-gray-400";
        dueLine = `<span class="${cls} text-xs">${done ? "Done" : days < 0 ? `${Math.abs(days)}d overdue` : `${days}d`}</span>`;
      } else {
        dueLine = `<span class="text-gray-600 text-xs">no date</span>`;
      }
      return `<div class="flex items-center gap-3 ${done ? "opacity-40" : ""}">
        <div class="w-1.5 h-1.5 rounded-full shrink-0" style="background:${color}"></div>
        <p class="text-sm flex-1 ${done ? "line-through" : ""}">${h.reminder_title}</p>
        <span class="text-xs text-gray-500">${h.subject}</span>
        ${dueLine}
      </div>`;
    }).join("");
  } catch {}
}

async function loadAssessments() {
  loadHomework();
  const el = document.getElementById("assessments-list");
  try {
    const assessments = await api("/api/assessments");
    if (!assessments.length) {
      el.innerHTML = `<p class="text-gray-500 text-sm">No assessments added yet.</p>`;
      return;
    }
    el.innerHTML = assessments.map(a => {
      const [ay, am, ad] = a.date.split("-").map(Number);
      const date = new Date(ay, am - 1, ad);
      const days = daysUntil(a.date);
      const isPast = days < 0;
      const urgency = isPast ? "text-gray-500" : days <= 7 ? "text-red-400 font-bold" : days <= 14 ? "text-yellow-400" : "text-gray-300";
      const color = SUBJECT_COLORS[a.subject] || "#6366f1";
      return `<div class="card flex items-center gap-4 ${isPast ? 'opacity-50' : ''}">
        <div class="w-1 self-stretch rounded-full shrink-0" style="background:${color}"></div>
        <div class="flex-1">
          <p class="font-medium">${a.title}</p>
          <p class="text-sm text-gray-400">${a.subject} · ${a.type}${a.weight ? ` · ${a.weight}%` : ""}</p>
          ${a.notes ? `<p class="text-xs text-gray-500">${a.notes}</p>` : ""}
        </div>
        <div class="text-right">
          <p class="text-sm ${urgency}">${isPast ? "Done" : `${days}d`}</p>
          <p class="text-xs text-gray-500">${date.toLocaleDateString()}</p>
        </div>
        <button onclick="editAssessment(${a.id})" class="text-gray-500 hover:text-blue-400 text-sm transition px-2" title="Edit">✎</button>
        <button onclick="deleteAssessment(${a.id})" class="text-gray-600 hover:text-red-400 text-lg transition">✕</button>
      </div>`;
    }).join("");
    window._assessments = assessments;
  } catch (e) {
    el.innerHTML = `<p class="text-red-400 text-sm">Error: ${e.message}</p>`;
  }
}

function showAssessmentForm() {
  window._editingAssessmentId = null;
  document.getElementById("assessment-form").classList.remove("hidden");
  document.getElementById("af-subject").value = "";
  document.getElementById("af-title").value = "";
  document.getElementById("af-type").value = "exam";
  document.getElementById("af-date").value = new Date().toISOString().split("T")[0];
  document.getElementById("af-weight").value = "";
  document.getElementById("af-notes").value = "";
  const hdr = document.querySelector("#assessment-form .section-title");
  if (hdr) hdr.textContent = "New Assessment";
}
function hideAssessmentForm() {
  window._editingAssessmentId = null;
  document.getElementById("assessment-form").classList.add("hidden");
}

function editAssessment(id) {
  const a = (window._assessments || []).find(x => x.id === id);
  if (!a) return;
  window._editingAssessmentId = id;
  document.getElementById("assessment-form").classList.remove("hidden");
  document.getElementById("af-subject").value = a.subject || "";
  document.getElementById("af-title").value   = a.title || "";
  document.getElementById("af-type").value    = a.type || "exam";
  document.getElementById("af-date").value    = (a.date || "").split("T")[0];
  document.getElementById("af-weight").value  = a.weight ?? "";
  document.getElementById("af-notes").value   = a.notes || "";
  const hdr = document.querySelector("#assessment-form .section-title");
  if (hdr) hdr.textContent = "Edit Assessment";
  document.getElementById("assessment-form").scrollIntoView({behavior: "smooth", block: "start"});
}

async function saveAssessment() {
  const payload = {
    subject: document.getElementById("af-subject").value,
    title: document.getElementById("af-title").value,
    type: document.getElementById("af-type").value,
    date: document.getElementById("af-date").value,
    weight: parseFloat(document.getElementById("af-weight").value) || 0,
    notes: document.getElementById("af-notes").value,
  };
  if (!payload.subject || !payload.title || !payload.date) { alert("Fill in all required fields."); return; }
  const id = window._editingAssessmentId;
  if (id) {
    await api(`/api/assessments/${id}`, "PUT", payload);
  } else {
    await api("/api/assessments", "POST", payload);
  }
  hideAssessmentForm();
  loadAssessments();
}

async function deleteAssessment(id) {
  if (!confirm("Delete this assessment?")) return;
  await api(`/api/assessments/${id}`, "DELETE");
  loadAssessments();
}

// ── Goals ─────────────────────────────────────────────────────────
async function loadGoals() {
  const el = document.getElementById("goals-list");
  try {
    const goals = await api("/api/goals");
    const goalsMap = {};
    goals.forEach(g => goalsMap[g.subject] = g);

    el.innerHTML = subjects.map(s => {
      const g = goalsMap[s.name] || {};
      const color = s.color || "#6366f1";
      const key = s.name.replace(/\s/g,'_');
      return `<div class="card" id="goal-card-${key}">
        <div class="flex items-center gap-3 mb-4">
          <div class="w-3 h-3 rounded-full" style="background:${color}"></div>
          <h3 class="font-bold">${s.name}</h3>
        </div>
        <div class="grid grid-cols-3 gap-4 mb-4">
          <div>
            <label class="label">Target Band</label>
            <input type="number" min="1" max="6" value="${g.target_band || 5}"
              id="goal-band-${key}" class="text-input w-full" />
          </div>
          <div>
            <label class="label">Target Mark (%)</label>
            <input type="number" min="0" max="100" value="${g.target_mark || 85}"
              id="goal-mark-${key}" class="text-input w-full" />
          </div>
          <div>
            <label class="label">Priority (1-10)</label>
            <input type="number" min="1" max="10" value="${g.priority || 5}"
              id="goal-priority-${key}" class="text-input w-full" />
          </div>
        </div>
        <div>
          <label class="label">Topics I'm studying (one per line)</label>
          <textarea id="goal-topics-${key}" rows="4" class="text-input w-full font-mono text-xs"
            placeholder="e.g. Circular Motion&#10;Momentum & Impulse&#10;Electromagnetism"
            style="resize:vertical">${g.topics || ""}</textarea>
        </div>
        <button onclick="saveGoal('${s.name}')" class="btn-primary mt-4 text-xs">Save</button>
      </div>`;
    }).join("");
  } catch (e) {
    el.innerHTML = `<p class="text-red-400 text-sm">Error: ${e.message}</p>`;
  }
}

async function saveGoal(subjectName) {
  const key = subjectName.replace(/\s/g, "_");
  const payload = {
    subject: subjectName,
    target_band: parseInt(document.getElementById(`goal-band-${key}`).value),
    target_mark: parseFloat(document.getElementById(`goal-mark-${key}`).value),
    priority: parseInt(document.getElementById(`goal-priority-${key}`).value),
    topics: document.getElementById(`goal-topics-${key}`).value.trim(),
  };
  await api("/api/goals", "POST", payload);
  const btn = event.target;
  btn.textContent = "Saved ✓";
  setTimeout(() => btn.textContent = "Save", 1500);
}

// ── Timer ─────────────────────────────────────────────────────────
let _timerInterval = null;
let _activeSessionId = null;
let _timerStart = null;
let _activeSubject = null;
let _activeTopic = "";
let _liveChartInterval = null;   // refreshes the cumulative + daily charts once a minute while a timer runs
let _gradientInterval = null;    // keeps the daily cumulative-avg trend number current once a second on the Timer tab

// Pausing: freezes the elapsed clock (and the eventual saved duration) without
// stopping the session. Capped at 5 minutes per pause — past that we auto-save
// and end the session, so a forgotten break doesn't sit open indefinitely.
const PAUSE_LIMIT_MS = 5 * 60 * 1000;
const PAUSE_WARN_MS = 10 * 1000;   // beep when this much pause time remains
let _pauseStart = null;      // Date the current pause began, or null while running
let _totalPausedMs = 0;      // ms paused so far this session, excluding any pause in progress
let _pauseWarned = false;    // whether the 10-seconds-left beep has already fired for this pause
let _audioCtx = null;

// Lazily created inside pauseTimer() (a real click), so it's already unlocked by the
// time the 10-second warning needs to play — browsers require a user gesture to start it.
function _ensureAudioCtx() {
  if (!_audioCtx) {
    try { _audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch { return null; }
  }
  if (_audioCtx.state === "suspended") _audioCtx.resume().catch(() => {});
  return _audioCtx;
}

// Three short beeps, ~220ms apart — the 10-seconds-left pause warning.
function _beep(times) {
  const ctx = _ensureAudioCtx();
  if (!ctx) return;
  for (let i = 0; i < times; i++) {
    const t0 = ctx.currentTime + i * 0.22;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.25, t0 + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.15);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + 0.16);
  }
}

// Real elapsed study time: wall-clock time since start, minus every pause
// (finished ones plus whatever's in progress). Frozen automatically while paused,
// since the growing in-progress-pause term cancels the growing Date.now() term.
function liveElapsedMs() {
  if (!_timerStart) return 0;
  const pausedSoFar = _totalPausedMs + (_pauseStart ? Date.now() - _pauseStart.getTime() : 0);
  return Math.max(0, Date.now() - _timerStart.getTime() - pausedSoFar);
}

function _resetPauseState() {
  _pauseStart = null;
  _totalPausedMs = 0;
  _pauseWarned = false;
  const btn = document.getElementById("timer-pause-btn");
  if (btn) btn.textContent = "Pause";
  const ind = document.getElementById("timer-pause-indicator");
  if (ind) { ind.style.display = "none"; ind.innerHTML = ""; ind.className = "streak"; }
}

function togglePause() {
  if (_pauseStart) resumeTimer(); else pauseTimer();
}

function pauseTimer() {
  if (!_activeSessionId || _pauseStart) return;
  _pauseStart = new Date();
  _pauseWarned = false;
  _ensureAudioCtx();   // warm up audio now, on this click, so the later warning beep isn't blocked
  const btn = document.getElementById("timer-pause-btn");
  if (btn) btn.textContent = "Resume";
  const ind = document.getElementById("timer-pause-indicator");
  if (ind) ind.className = "streak streak-paused";
  _renderPauseIndicator(PAUSE_LIMIT_MS);
}

function resumeTimer() {
  if (!_pauseStart) return;
  _totalPausedMs += Date.now() - _pauseStart.getTime();
  _pauseStart = null;
  _pauseWarned = false;
  const btn = document.getElementById("timer-pause-btn");
  if (btn) btn.textContent = "Pause";
  const ind = document.getElementById("timer-pause-indicator");
  if (ind) { ind.style.display = "none"; ind.innerHTML = ""; }
  _refreshLiveChartsNow();   // pick the live stats back up right away rather than waiting for the next minute tick
}

function _renderPauseIndicator(remainMs) {
  const ind = document.getElementById("timer-pause-indicator");
  if (!ind) return;
  const remainSec = Math.max(0, Math.ceil(remainMs / 1000));
  const m = Math.floor(remainSec / 60), s = remainSec % 60;
  ind.style.display = "";
  ind.innerHTML = `<div class="streak-line"><span class="streak-dot"></span> Paused &middot; auto-resumes in <span class="streak-num">${m}:${String(s).padStart(2, "0")}</span></div>`;
}

// ── Shared date-range filter (Timer tab charts) ──────────────────────────
// One slider drives every chart on the page: cumulative, daily, avg-by-hour
// and the advanced-stats panel all read from _chartSessions, which is
// _allSessions narrowed to the currently selected [minIdx, maxIdx] day window.
let _allSessions = [];            // every completed session, unfiltered, sorted by start time
let _dateBounds = null;           // { minDay, maxDay, totalDays } — full data range, in UTC day-keys
let _dateSel = null;              // { minIdx, maxIdx } — selected sub-range, as day offsets from minDay
let _dateUserSet = false;         // becomes true once the user drags a handle; until then the range auto-follows new data
let _dateRangeRAF = null;

function _dayKeyOf(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

// _dayKeyOf expects a "local wall-clock time mislabeled as UTC" ms value (how every
// started_at is stored — see localWallClockISO), so it can recover the right local
// calendar day via UTC getters. Date.now() is real UTC and must NOT be passed to it
// directly: for anyone east of Greenwich, real UTC is still "yesterday" for hours
// after local midnight, which silently mis-keys "today" by a day.
function _wallClockNowMs() {
  const d = new Date();
  return d.getTime() - d.getTimezoneOffset() * 60000;
}

// (Re)compute the full data range and reconcile the current selection against it.
// Handles the pinned to start/end so the window keeps following new data until
// the user deliberately narrows it.
function _setupDateRangeSlider(sessions) {
  const minInput = document.getElementById("date-range-min");
  const maxInput = document.getElementById("date-range-max");
  if (!minInput || !maxInput) return;
  // Bounds come from completed sessions, but a session actively recording right
  // now can be on a day with no completed session yet (e.g. today's first
  // session of the day, still running) -- without this, "today" would fall
  // outside the default full-range window and the live session would silently
  // vanish from every chart until it's stopped, no matter how live the refresh is.
  const liveDay = (_activeSessionId && _timerStart) ? _dayKeyOf(_wallClockNowMs()) : null;
  if (!sessions.length && liveDay == null) {
    minInput.disabled = maxInput.disabled = true;
    _dateBounds = null;
    _dateSel = null;
    _updateDateRangeLabel();
    _updateDateRangeFill();
    return;
  }
  const DAY = 86400000;
  let minDay = sessions.length ? _dayKeyOf(new Date(sessions[0].started_at).getTime()) : liveDay;
  let maxDay = sessions.length ? _dayKeyOf(new Date(sessions[sessions.length - 1].started_at).getTime()) : liveDay;
  if (liveDay != null) {
    if (liveDay > maxDay) maxDay = liveDay;
    if (liveDay < minDay) minDay = liveDay;
  }
  const totalDays = Math.round((maxDay - minDay) / DAY);
  const prevBounds = _dateBounds;
  const prevSel = _dateSel;
  const wasPinnedMin = !prevSel || prevSel.minIdx === 0;
  const wasPinnedMax = !prevSel || !prevBounds || prevSel.maxIdx === prevBounds.totalDays;
  _dateBounds = { minDay, maxDay, totalDays };
  if (!_dateUserSet) {
    _dateSel = { minIdx: 0, maxIdx: totalDays };
  } else {
    let minIdx = wasPinnedMin ? 0 : Math.min(prevSel.minIdx, totalDays);
    let maxIdx = wasPinnedMax ? totalDays : Math.min(prevSel.maxIdx, totalDays);
    if (minIdx > maxIdx) minIdx = maxIdx;
    _dateSel = { minIdx, maxIdx };
  }
  minInput.min = maxInput.min = 0;
  minInput.max = maxInput.max = totalDays;
  minInput.value = _dateSel.minIdx;
  maxInput.value = _dateSel.maxIdx;
  minInput.disabled = maxInput.disabled = totalDays === 0;
  _updateDateRangeLabel();
  _updateDateRangeFill();
}

function _fmtDateRangeDay(ms) {
  return new Date(ms).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

function _updateDateRangeLabel() {
  const label = document.getElementById("date-range-label");
  if (!label) return;
  if (!_dateBounds || !_dateSel) { label.textContent = "No sessions yet"; return; }
  const DAY = 86400000;
  const lo = _dateBounds.minDay + _dateSel.minIdx * DAY;
  const hi = _dateBounds.minDay + _dateSel.maxIdx * DAY;
  const isFull = _dateSel.minIdx === 0 && _dateSel.maxIdx === _dateBounds.totalDays;
  const days = _dateSel.maxIdx - _dateSel.minIdx + 1;
  label.textContent = isFull
    ? `${_fmtDateRangeDay(lo)} – ${_fmtDateRangeDay(hi)} (all time)`
    : `${_fmtDateRangeDay(lo)} – ${_fmtDateRangeDay(hi)} (${days} day${days === 1 ? "" : "s"})`;
}

function _updateDateRangeFill() {
  const fill = document.getElementById("date-range-fill");
  if (!fill) return;
  if (!_dateBounds || !_dateSel || _dateBounds.totalDays === 0) { fill.style.left = "7px"; fill.style.right = "7px"; fill.style.width = "auto"; return; }
  fill.style.right = "auto";
  const total = _dateBounds.totalDays;
  const trackInset = 7;   // matches .date-range-rail's left/right inset (half the thumb width)
  const usable = m => `calc(${trackInset}px + (100% - ${2 * trackInset}px) * ${m})`;
  fill.style.left = usable(_dateSel.minIdx / total);
  fill.style.width = `calc((100% - ${2 * trackInset}px) * ${(_dateSel.maxIdx - _dateSel.minIdx) / total})`;
}

// Dragged handle re-renders every frame; keep the just-dragged thumb on top so
// it doesn't get "trapped" under the other one when the handles are close together.
function onDateRangeInput(which) {
  const minInput = document.getElementById("date-range-min");
  const maxInput = document.getElementById("date-range-max");
  let lo = +minInput.value, hi = +maxInput.value;
  if (lo > hi) {
    if (which === "min") { hi = lo; maxInput.value = hi; } else { lo = hi; minInput.value = lo; }
  }
  minInput.style.zIndex = which === "min" ? 3 : 2;
  maxInput.style.zIndex = which === "max" ? 3 : 2;
  _dateSel = { minIdx: lo, maxIdx: hi };
  _dateUserSet = true;
  _updateDateRangeLabel();
  _updateDateRangeFill();
  if (_dateRangeRAF) cancelAnimationFrame(_dateRangeRAF);
  _dateRangeRAF = requestAnimationFrame(() => renderStudyCharts());
}

function resetDateRange() {
  if (!_dateBounds) return;
  _dateUserSet = false;
  _dateSel = { minIdx: 0, maxIdx: _dateBounds.totalDays };
  const minInput = document.getElementById("date-range-min");
  const maxInput = document.getElementById("date-range-max");
  if (minInput) minInput.value = 0;
  if (maxInput) maxInput.value = _dateBounds.totalDays;
  _updateDateRangeLabel();
  _updateDateRangeFill();
  renderStudyCharts();
}

async function dedupeCsv() {
  try {
    const res = await api("/api/sessions/dedupe-csv", "POST");
    if (res.removed > 0) showToast(`Removed ${res.removed} duplicate CSV row${res.removed === 1 ? "" : "s"}`);
  } catch {}
}

async function loadTimerView() {
  dedupeCsv();   // tidy the study log whenever the Timer tab is opened
  await Promise.all([checkActiveSession(), loadTimerStats(), loadSessionHistory(), loadStudyCharts()]);
  startGradientRefresh();
  // pre-fill log datetime to now
  const now = new Date();
  now.setMinutes(now.getMinutes() - now.getTimezoneOffset());
  document.getElementById("log-datetime").value = now.toISOString().slice(0, 16);
}

// Current local wall-clock instant, tagged +00:00 (matches the app's CSV/display convention).
// offsetMs (optional) is subtracted first — used to back-date past any paused time so
// a session's saved duration excludes it without needing a schema change.
function localWallClockISO(offsetMs = 0) {
  const d = new Date(Date.now() - offsetMs);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19) + "+00:00";
}
// Turn a stored wall-clock-tagged-UTC timestamp back into the real local instant (for live elapsed)
function wallClockToLocalDate(iso) {
  const d = new Date(iso);
  return new Date(d.getTime() + d.getTimezoneOffset() * 60000);
}

async function checkActiveSession() {
  try {
    const session = await api("/api/sessions/active");
    if (session) {
      _activeSessionId = session.id;
      _timerStart = wallClockToLocalDate(session.started_at);
      const subj = session.subject;
      const topic = session.topic || "";
      _activeSubject = subj;
      _activeTopic = topic;
      document.getElementById("timer-active-label").textContent =
        `${subj}${topic ? " — " + topic : ""}`;
      setTimerRunning(true);
      startTickInterval();
      startLiveChartRefresh();
    } else {
      setTimerRunning(false);
    }
  } catch {}
}

function setTimerRunning(running) {
  document.getElementById("timer-controls-idle").classList.toggle("hidden", running);
  document.getElementById("timer-controls-running").classList.toggle("hidden", !running);
  _resetPauseState();   // every fresh/resumed-on-reload session starts unpaused
  if (!running) {
    document.getElementById("timer-display").textContent = "00:00:00";
    document.getElementById("timer-active-label").textContent = "";
    const ts = document.getElementById("timer-streak");
    if (ts) { ts.style.display = "none"; ts.innerHTML = ""; }
  }
}

function startTickInterval() {
  if (_timerInterval) clearInterval(_timerInterval);
  const tick = () => {
    if (!_timerStart) return;
    const elapsed = Math.floor(liveElapsedMs() / 1000);
    const h = Math.floor(elapsed / 3600);
    const m = Math.floor((elapsed % 3600) / 60);
    const s = elapsed % 60;
    document.getElementById("timer-display").textContent =
      `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`;
    if (_pauseStart) {
      const remainMs = PAUSE_LIMIT_MS - (Date.now() - _pauseStart.getTime());
      if (remainMs <= 0) { stopTimer(true); return; }   // hit the 5-minute cap — auto-save and end the session
      if (remainMs <= PAUSE_WARN_MS && !_pauseWarned) { _pauseWarned = true; _beep(3); }
      _renderPauseIndicator(remainMs);
    }
    updateStreakCountdown();
  };
  tick();                                // paint immediately, then every second
  _timerInterval = setInterval(tick, 1000);
}

// Under the live clock: how much more study time today until the 7-day moving
// average climbs above the 30-day — which is exactly what keeps the streak going.
// Solving ma7(today) > ma30(today) for today's total gives the threshold below.
// Counts down live with the timer, in the same dot + text style as the streak.
function updateStreakCountdown() {
  const host = document.getElementById("timer-streak");
  if (!host) return;
  if (!_activeSessionId || !_timerStart || !_allSessions.length) { host.style.display = "none"; return; }
  const DAY = 86400000;
  const keyOf = iso => { const d = new Date(iso); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
  // day the running session counts toward (its wall-clock start date, matching the chart)
  const startWall = new Date(_timerStart.getTime() - _timerStart.getTimezoneOffset() * 60000);
  const dayKey = Date.UTC(startWall.getUTCFullYear(), startWall.getUTCMonth(), startWall.getUTCDate());
  // daily study totals (hours) from completed sessions, keyed by wall-clock day
  // (always the full history — the streak tracks real progress, independent of the chart date-range filter)
  const totals = {};
  let dayBase = 0;
  _allSessions.forEach(s => {
    const k = keyOf(s.started_at);
    const hrs = s.duration_mins / 60;
    totals[k] = (totals[k] || 0) + hrs;
    if (k === dayKey) dayBase += hrs;
  });
  // sums of the days *before* today: s7 = prior 6 days, s30 = prior 29 days
  let s7 = 0, s30 = 0;
  for (let n = 1; n <= 29; n++) {
    const v = totals[dayKey - n * DAY] || 0;
    if (n <= 6) s7 += v;
    s30 += v;
  }
  // today's total must exceed this for ma7 (÷7) to overtake ma30 (÷30):
  //   (s7 + x)/7 > (s30 + x)/30  ⇒  x > (7·s30 − 30·s7) / 23
  const threshold = (7 * s30 - 30 * s7) / 23;
  const liveHrs = liveElapsedMs() / 3600000;
  const remainingSec = Math.max(0, Math.round((threshold - (dayBase + liveHrs)) * 3600));
  host.style.display = "";
  if (remainingSec <= 0) {
    host.className = "streak streak-record";
    host.innerHTML = `<div class="streak-line"><span class="streak-dot"></span> Streak secured for today</div>`;
  } else {
    const h = Math.floor(remainingSec / 3600), m = Math.floor((remainingSec % 3600) / 60), s = remainingSec % 60;
    const clock = h > 0
      ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
      : `${m}:${String(s).padStart(2, "0")}`;
    host.className = "streak streak-on";
    host.innerHTML = `<div class="streak-line"><span class="streak-dot"></span> <span class="streak-num">${clock}</span> until streak continues</div>`;
  }
}

// While a timer is actually recording (running, not paused), redraw the charts
// AND the Time-by-Subject stat cards every minute so every stat on the page grows
// in step with the live elapsed time, not just once you hit Stop & Save. Fires
// once immediately too, so starting or resuming shows up right away instead of
// waiting up to a minute for the first tick.
function _refreshLiveChartsNow() {
  if (!_activeSessionId || window._currentView !== "timer") return;
  loadStudyCharts({ liveOnly: true });
  loadTimerStats();
}

function startLiveChartRefresh() {
  if (_liveChartInterval) clearInterval(_liveChartInterval);
  _refreshLiveChartsNow();
  _liveChartInterval = setInterval(() => {
    if (_pauseStart) return;   // no study time accruing while paused — nothing new to show
    _refreshLiveChartsNow();
  }, 60000);
}

function stopLiveChartRefresh() {
  if (_liveChartInterval) clearInterval(_liveChartInterval);
  _liveChartInterval = null;
}

// Recomputes the "avg trend" numbers (no SVG re-render, no network fetch)
// from already-loaded session data: how much the cumulative, 7-day and
// 30-day average lines moved from yesterday to today, plus their current
// values. Builds a per-day hours array so the 7/30-day trailing averages
// match what the chart itself draws.
function updateDailyGradient() {
  const gradHost = document.getElementById("daily-gradient");
  if (!gradHost) return;
  const DAY = 86400000;
  const inRange = s => {
    if (!_dateBounds || !_dateSel) return true;
    const k = _dayKeyOf(new Date(s.started_at).getTime());
    const lo = _dateBounds.minDay + _dateSel.minIdx * DAY;
    const hi = _dateBounds.minDay + _dateSel.maxIdx * DAY;
    return k >= lo && k <= hi;
  };
  const sessions = (_allSessions || []).filter(inRange);
  const live = liveChartSession();
  const chartSessions = live && inRange(live) ? [...sessions, live] : sessions;
  if (!chartSessions.length) { gradHost.innerHTML = ""; return; }
  const dayKey = ms => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
  const totals = {};
  let firstDay = Infinity, lastDay = -Infinity;
  chartSessions.forEach(s => {
    const k = dayKey(new Date(s.started_at).getTime());
    totals[k] = (totals[k] || 0) + s.duration_mins / 60;
    if (k < firstDay) firstDay = k;
    if (k > lastDay) lastDay = k;
  });
  const dayCount = Math.round((lastDay - firstDay) / DAY) + 1;
  if (dayCount < 2) { gradHost.innerHTML = ""; return; }
  const days = [];
  for (let t = firstDay; t <= lastDay; t += DAY) days.push(totals[t] || 0);
  const trailingAvg = (i, w) => {
    let sum = 0, n = 0;
    for (let j = Math.max(0, i - w + 1); j <= i; j++) { sum += days[j]; n++; }
    return sum / n;
  };
  const runningAvg = i => {
    let sum = 0;
    for (let j = 0; j <= i; j++) sum += days[j];
    return sum / (i + 1);
  };
  const todayIdx = days.length - 1;
  const trendLine = (label, today, yesterday) => {
    const deltaSec = (today - yesterday) * 3600;
    const cls = deltaSec > 0 ? "grad-up" : deltaSec < 0 ? "grad-down" : "grad-flat";
    const arrow = deltaSec > 0 ? "▲" : deltaSec < 0 ? "▼" : "▬";
    const sign = deltaSec >= 0 ? "+" : "";
    return `<div class="grad-line">${label} trend: <span class="grad-value ${cls}">${arrow} ${sign}${deltaSec.toFixed(3)}s today</span></div>`;
  };
  const cumAvgToday = runningAvg(todayIdx), cumAvgYesterday = runningAvg(todayIdx - 1);
  const ma7Today = trailingAvg(todayIdx, 7), ma7Yesterday = trailingAvg(todayIdx - 1, 7);
  const ma30Today = trailingAvg(todayIdx, 30), ma30Yesterday = trailingAvg(todayIdx - 1, 30);
  gradHost.innerHTML =
    trendLine("Cumulative avg", cumAvgToday, cumAvgYesterday) +
    trendLine("7-day avg", ma7Today, ma7Yesterday) +
    trendLine("30-day avg", ma30Today, ma30Yesterday) +
    `<div class="grad-values">
      <div>30-day avg: <span class="grad-num">${_fmtHMS(ma30Today)}</span></div>
      <div>7-day avg: <span class="grad-num">${_fmtHMS(ma7Today)}</span></div>
      <div>Cumulative avg: <span class="grad-num">${_fmtHMS(cumAvgToday)}</span></div>
    </div>`;
  gradHost.title = "Change in the cumulative-, 7-day- and 30-day-average lines from yesterday to today, and their current values";
}

// Keeps the daily cumulative-avg trend number current once a second while the
// Timer tab is open — cheap since it skips the SVG re-render. Self-stops on
// tab switch.
function startGradientRefresh() {
  if (_gradientInterval) clearInterval(_gradientInterval);
  _gradientInterval = setInterval(() => {
    if (window._currentView !== "timer") {
      clearInterval(_gradientInterval);
      _gradientInterval = null;
      return;
    }
    updateDailyGradient();
  }, 1000);
}

// A synthetic "completed-looking" session for the currently running timer, so
// the live elapsed time flows into the cumulative + daily charts. Uses the same
// wall-clock-tagged-UTC convention as stored sessions. Returns null when idle.
function liveChartSession() {
  if (!_activeSessionId || !_timerStart) return null;
  const elapsedMins = liveElapsedMs() / 60000;
  if (elapsedMins <= 0) return null;
  const startedISO =
    new Date(_timerStart.getTime() - _timerStart.getTimezoneOffset() * 60000)
      .toISOString().slice(0, 19) + "+00:00";
  return {
    id: "__live__",
    subject: _activeSubject,
    topic: _activeTopic || "",
    duration_mins: elapsedMins,
    started_at: startedISO,
    ended_at: localWallClockISO(),
    is_manual: false,
    __live: true,
  };
}

async function startTimer() {
  const subject = document.getElementById("timer-subject").value;
  const topic = document.getElementById("timer-topic").value.trim();
  if (!subject) { alert("Select a subject first."); return; }
  try {
    const res = await api("/api/sessions/start", "POST", { subject, topic, started_at: localWallClockISO() });
    _activeSessionId = res.session_id;
    _activeSubject = subject;
    _activeTopic = topic;
    _timerStart = new Date();   // real local now, for the live elapsed clock
    document.getElementById("timer-active-label").textContent =
      `${subject}${topic ? " — " + topic : ""}`;
    setTimerRunning(true);
    startTickInterval();
    startLiveChartRefresh();
  } catch (e) {
    alert(`Error: ${e.message}`);
  }
}

// auto = true when this is the automatic save triggered by hitting the 5-minute pause cap
async function stopTimer(auto) {
  if (!_activeSessionId) return;
  clearInterval(_timerInterval);
  _timerInterval = null;
  stopLiveChartRefresh();
  // fold in whatever pause is still in progress so the paused time is fully excluded below
  if (_pauseStart) { _totalPausedMs += Date.now() - _pauseStart.getTime(); _pauseStart = null; }
  try {
    const res = await api("/api/sessions/stop", "POST", { session_id: _activeSessionId, ended_at: localWallClockISO(_totalPausedMs) });
    const mins = res.duration_mins;
    const h = Math.floor(mins / 60);
    const m = Math.floor(mins % 60);
    _activeSessionId = null;
    _activeSubject = null;
    _activeTopic = "";
    _timerStart = null;
    setTimerRunning(false);
    await Promise.all([loadTimerStats(), loadSessionHistory(), loadStudyCharts()]);
    const savedPart = h > 0 ? `${h}h ${m}min saved!` : `${Math.round(mins)}min saved!`;
    showToast(auto ? `Pause limit reached — ${savedPart}` : savedPart);
  } catch (e) {
    alert(`Error: ${e.message}`);
  }
}

async function cancelTimer() {
  if (!_activeSessionId) return;
  if (!confirm("Discard this timer session?")) return;
  clearInterval(_timerInterval);
  _timerInterval = null;
  stopLiveChartRefresh();
  try {
    await api(`/api/sessions/${_activeSessionId}`, "DELETE");
  } catch {}
  _activeSessionId = null;
  _activeSubject = null;
  _activeTopic = "";
  _timerStart = null;
  setTimerRunning(false);
  loadStudyCharts();   // drop the live session's contribution back out of the charts
}

async function logSession() {
  const subject = document.getElementById("log-subject").value;
  const topic = document.getElementById("log-topic").value.trim();
  const duration = parseFloat(document.getElementById("log-duration").value);
  const datetime = document.getElementById("log-datetime").value;
  const notes = document.getElementById("log-notes").value.trim();
  if (!subject || !duration || duration <= 0) {
    alert("Fill in subject and duration.");
    return;
  }
  try {
    await api("/api/sessions/log", "POST", {
      subject, topic, duration_mins: duration,
      started_at: datetime ? datetime + ":00+00:00" : "",
      notes,
    });
    document.getElementById("log-duration").value = "";
    document.getElementById("log-topic").value = "";
    document.getElementById("log-notes").value = "";
    await Promise.all([loadTimerStats(), loadSessionHistory(), loadStudyCharts()]);
    showToast("Session logged!");
  } catch (e) {
    alert(`Error: ${e.message}`);
  }
}

let _selectedSubject = null;

async function loadTimerStats() {
  const el = document.getElementById("timer-stats");
  try {
    const stats = await api("/api/sessions/stats");
    // Fold the currently running (not-yet-saved) session's elapsed time into its
    // subject's card, so these totals keep growing live instead of jumping only
    // when the session is stopped. duration_mins already excludes any pause.
    const live = liveChartSession();
    if (live) {
      const hit = stats.find(s => s.subject === live.subject);
      if (hit) hit.total_mins = +(hit.total_mins + live.duration_mins).toFixed(1);
      else stats.push({ subject: live.subject, total_mins: +live.duration_mins.toFixed(1), session_count: 0 });
    }
    if (!stats.length) {
      el.innerHTML = `<p class="text-gray-500 text-sm">No sessions yet.</p>`;
      return;
    }
    const cards = stats.map(s => {
      const color = SUBJECT_COLORS[s.subject] || "#8c9ae0";
      const hrs = (s.total_mins / 60).toFixed(1);
      const sel = s.subject === _selectedSubject;
      return `<div onclick="selectTimerSubject('${s.subject.replace(/'/g, "\\'")}')"
        class="card text-center flex-1 min-w-0 cursor-pointer"
        style="padding:0.55rem 0.4rem;${sel ? "outline:2px solid var(--dell-red);outline-offset:-2px;" : ""}">
        <div class="w-2 h-2 rounded-full mx-auto mb-1" style="background:${color}"></div>
        <p class="text-[11px] truncate" style="color:var(--ink-muted)">${s.subject}</p>
        <p class="text-base font-bold leading-tight">${hrs}h</p>
        <p class="text-[10px]" style="color:var(--ink-faint)">${s.session_count} sessions</p>
      </div>`;
    });
    // Grand total across every subject — inverted card so it reads as a summary, not a filter
    const totalMins = stats.reduce((t, s) => t + s.total_mins, 0);
    const totalSessions = stats.reduce((t, s) => t + s.session_count, 0);
    const totalCard = `<div title="Total time studied across all subjects"
      class="card text-center flex-1 min-w-0"
      style="padding:0.55rem 0.4rem;background:var(--ink);border-color:var(--ink);">
      <div class="w-2 h-2 rounded-full mx-auto mb-1" style="background:var(--dell-red)"></div>
      <p class="text-[11px] truncate" style="color:var(--canvas)">Total</p>
      <p class="text-base font-bold leading-tight" style="color:var(--canvas)">${(totalMins / 60).toFixed(1)}h</p>
      <p class="text-[10px]" style="color:var(--canvas);opacity:0.7">${totalSessions} sessions</p>
    </div>`;
    el.innerHTML = totalCard + cards.join("");
  } catch {}
}

// Click a subject card -> highlight it across the charts + filter session history
function selectTimerSubject(subj) {
  _selectedSubject = _selectedSubject === subj ? null : subj;
  const filter = document.getElementById("history-subject-filter");
  if (filter) filter.value = _selectedSubject || "";
  loadTimerStats();
  loadStudyCharts();
  loadSessionHistory();
}

async function loadSessionHistory() {
  const el = document.getElementById("session-history");
  const subject = document.getElementById("history-subject-filter")?.value || "";
  try {
    const url = subject ? `/api/sessions?subject=${encodeURIComponent(subject)}&limit=100000` : "/api/sessions?limit=100000";
    const sessions = await api(url);
    if (!sessions.length) {
      el.innerHTML = `<p class="text-gray-500 text-sm">No sessions logged yet.</p>`;
      return;
    }
    _editSessions = {};
    sessions.forEach(s => { _editSessions[s.id] = s; });
    el.innerHTML = sessions.map(s => {
      const color = SUBJECT_COLORS[s.subject] || "#6366f1";
      const mins = s.duration_mins || 0;
      const h = Math.floor(mins / 60);
      const m = Math.round(mins % 60);
      const duration = h > 0 ? `${h}h ${m}m` : `${m}m`;
      const date = s.started_at ? new Date(s.started_at).toLocaleString([], {
        month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC"
      }) : "";
      const isManual = s.is_manual ? `<span class="text-xs text-gray-600 ml-1">manual</span>` : "";
      const isActive = !s.ended_at ? `<span class="text-xs text-green-400 font-medium">live</span>` : "";
      return `<div class="flex items-center gap-3 p-3 bg-gray-800 rounded-lg">
        <div class="w-1.5 h-8 rounded-full shrink-0" style="background:${color}"></div>
        <div class="flex-1 min-w-0">
          <div class="flex items-center gap-2">
            <p class="text-sm font-medium">${s.subject}</p>
            ${isManual}${isActive}
          </div>
          ${s.topic ? `<p class="text-xs text-gray-400 truncate">${s.topic}</p>` : ""}
          ${s.notes ? `<p class="text-xs text-gray-500 truncate italic">${s.notes}</p>` : ""}
        </div>
        <div class="text-right shrink-0">
          <p class="text-sm font-mono font-medium">${duration}</p>
          <p class="text-xs text-gray-500">${date}</p>
        </div>
        <button onclick="openEditSession(${s.id})" class="text-gray-600 hover:text-indigo-400 transition text-base shrink-0" title="Edit">✎</button>
        <button onclick="deleteSession(${s.id})" class="text-gray-600 hover:text-red-400 transition text-lg shrink-0" title="Delete">✕</button>
      </div>`;
    }).join("");
  } catch {}
}

async function deleteSession(id) {
  if (!confirm("Delete this session?")) return;
  await api(`/api/sessions/${id}`, "DELETE");
  await Promise.all([loadTimerStats(), loadSessionHistory(), loadStudyCharts()]);
}

// ── Edit session ──────────────────────────────────────────────────
let _editSessions = {};

function openEditSession(id) {
  const s = _editSessions[id] || _chartSessions.find(x => x.id === id);
  if (!s) return;
  const sel = document.getElementById("edit-subject");
  // Ensure the session's own subject is an option (legacy subjects may not be in config)
  if (s.subject && ![...sel.options].some(o => o.value === s.subject)) {
    const opt = document.createElement("option");
    opt.value = s.subject;
    opt.textContent = s.subject;
    sel.appendChild(opt);
  }
  document.getElementById("edit-session-id").value = id;
  sel.value = s.subject;
  document.getElementById("edit-topic").value = s.topic || "";
  document.getElementById("edit-duration").value = s.duration_mins || 0;
  if (s.started_at) {
    // show the stored wall-clock time (CSV convention: times are UTC-tagged wall-clock)
    document.getElementById("edit-datetime").value = new Date(s.started_at).toISOString().slice(0, 16);
  } else {
    document.getElementById("edit-datetime").value = "";
  }
  document.getElementById("edit-notes").value = s.notes || "";
  document.getElementById("edit-session-modal").classList.remove("hidden");
}

function closeEditModal() {
  document.getElementById("edit-session-modal").classList.add("hidden");
}

async function saveEditSession() {
  const id = document.getElementById("edit-session-id").value;
  const subject = document.getElementById("edit-subject").value;
  const topic = document.getElementById("edit-topic").value.trim();
  const duration_mins = parseFloat(document.getElementById("edit-duration").value);
  const dtVal = document.getElementById("edit-datetime").value;
  const notes = document.getElementById("edit-notes").value.trim();
  if (!subject || !dtVal || !duration_mins || duration_mins <= 0) {
    alert("Fill in subject, a valid date/time, and duration.");
    return;
  }
  try {
    await api(`/api/sessions/${id}`, "PUT", {
      subject, topic, duration_mins,
      started_at: dtVal + ":00+00:00",
      notes,
    });
    closeEditModal();
    await Promise.all([loadTimerStats(), loadSessionHistory(), loadStudyCharts()]);
    showToast("Session updated");
  } catch (e) {
    alert(`Error: ${e.message}`);
  }
}

// ── Study charts (matplotlib-style, hand-drawn SVG) ───────────────
function _esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function _niceNum(range, round) {
  range = range || 1;
  const exp = Math.floor(Math.log10(range));
  const f = range / Math.pow(10, exp);
  let nf;
  if (round) nf = f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10;
  else nf = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
  return nf * Math.pow(10, exp);
}

function _niceTicks(min, max, n) {
  n = n || 6;
  if (max <= min) max = min + 1;
  const step = _niceNum(_niceNum(max - min, false) / (n - 1), true);
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step * 0.5; v += step) ticks.push(+v.toFixed(6));
  return { ticks, lo, hi, step };
}

// Same shape as _niceTicks but with a caller-chosen fixed step instead of an
// auto-picked "nice" one (e.g. forcing 1-hour gridlines).
function _fixedTicks(min, max, step) {
  if (max <= min) max = min + step;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step * 0.5; v += step) ticks.push(+v.toFixed(6));
  return { ticks, lo, hi, step };
}

function _fmtNum(v) {
  return Math.abs(v) >= 100 ? Math.round(v).toString() : (+v.toFixed(1)).toString();
}

// Decimal hours -> "H:MM:SS"
function _fmtHMS(hours) {
  const totalSec = Math.round(hours * 3600);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

// Shared live mouse-crosshair overlay. Returns data-attrs to stamp on the <svg>
// (plot geometry + data ranges) and a hidden <g> to append at the end of the SVG.
// attachCrosshairs() reads the attrs and drives it from real-time mouse position.
function _crosshairDefs(cfg) {
  const q = s => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  const attrs =
    ` data-ch="1" data-ml="${cfg.ml}" data-mt="${cfg.mt}" data-pw="${cfg.pw}" data-ph="${cfg.ph}"` +
    ` data-xmin="${cfg.xmin}" data-xmax="${cfg.xmax}" data-yhi="${cfg.yhi}"` +
    ` data-xtype="${cfg.xtype}" data-yunit="${q(cfg.yunit || "")}"` +
    (cfg.labels ? ` data-labels="${q(JSON.stringify(cfg.labels))}"` : "");
  const group =
    `<g class="crosshair" pointer-events="none" style="display:none">` +
    `<line class="ch-v" y1="${cfg.mt}" y2="${cfg.mt + cfg.ph}" stroke="#e91d2a" stroke-width="0.8" stroke-dasharray="4 3"/>` +
    `<line class="ch-h" x1="${cfg.ml}" x2="${cfg.ml + cfg.pw}" stroke="#e91d2a" stroke-width="0.8" stroke-dasharray="4 3"/>` +
    `<circle class="ch-dot" r="2.6" fill="#e91d2a"/>` +
    `<text class="ch-x" font-size="11.5" stroke="#ffffff" stroke-width="3" paint-order="stroke" fill="#111" font-family="Helvetica,Arial,sans-serif"></text>` +
    `<text class="ch-y" font-size="11.5" font-weight="700" stroke="#ffffff" stroke-width="3" paint-order="stroke" fill="#111" font-family="Helvetica,Arial,sans-serif"></text>` +
    `</g>`;
  return { attrs, group };
}

// Wire the mouse crosshair on every chart <svg> that carries data-ch attributes.
// Idempotent: re-rendered charts get a fresh <svg> (re-wired); untouched ones are skipped.
function attachCrosshairs(root) {
  (root || document).querySelectorAll("svg[data-ch]").forEach(svg => {
    if (svg._chOn) return;
    svg._chOn = true;
    const ml = +svg.dataset.ml, mt = +svg.dataset.mt, pw = +svg.dataset.pw, ph = +svg.dataset.ph;
    const xmin = +svg.dataset.xmin, xmax = +svg.dataset.xmax, yhi = +svg.dataset.yhi;
    const xtype = svg.dataset.xtype, yunit = svg.dataset.yunit || "";
    let labels = null;
    try { labels = svg.dataset.labels ? JSON.parse(svg.dataset.labels) : null; } catch {}
    const grp = svg.querySelector(".crosshair");
    if (!grp) return;
    const vln = grp.querySelector(".ch-v"), hln = grp.querySelector(".ch-h"), dot = grp.querySelector(".ch-dot");
    const xt = grp.querySelector(".ch-x"), yt = grp.querySelector(".ch-y");
    const fmtX = dx => {
      if (xtype === "time") return new Date(dx).toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" });
      if (xtype === "band" && labels && labels.length) {
        const idx = Math.max(0, Math.min(labels.length - 1, Math.floor(dx)));
        return labels[idx];
      }
      return _fmtNum(dx);
    };
    const move = e => {
      const ctm = svg.getScreenCTM();
      if (!ctm) return;
      const pt = svg.createSVGPoint();
      pt.x = e.clientX; pt.y = e.clientY;
      const loc = pt.matrixTransform(ctm.inverse());
      if (loc.x < ml || loc.x > ml + pw || loc.y < mt || loc.y > mt + ph) { grp.style.display = "none"; return; }
      grp.style.display = "";
      const cx = loc.x, cy = loc.y;
      vln.setAttribute("x1", cx); vln.setAttribute("x2", cx);
      hln.setAttribute("y1", cy); hln.setAttribute("y2", cy);
      dot.setAttribute("cx", cx); dot.setAttribute("cy", cy);
      const dataX = xmin + (cx - ml) / pw * (xmax - xmin);
      const dataY = yhi * (1 - (cy - mt) / ph);
      const nearRight = cx > ml + pw * 0.72;
      const tx = nearRight ? cx - 8 : cx + 8;
      const anchor = nearRight ? "end" : "start";
      let ty = cy - 9;
      if (ty < mt + 13) ty = cy + 22;
      xt.setAttribute("x", tx); xt.setAttribute("y", ty); xt.setAttribute("text-anchor", anchor);
      xt.textContent = fmtX(dataX);
      yt.setAttribute("x", tx); yt.setAttribute("y", ty + 14); yt.setAttribute("text-anchor", anchor);
      if (yunit === "h") {
        const totalMin = Math.max(0, Math.round(dataY * 60));   // hours → H:MM (e.g. 3.4h → "3:24")
        yt.textContent = `${Math.floor(totalMin / 60)}:${String(totalMin % 60).padStart(2, "0")}`;
      } else {
        yt.textContent = (Math.round(dataY * 10) / 10) + yunit;
      }
    };
    svg.addEventListener("mousemove", move);
    svg.addEventListener("mouseleave", () => { grp.style.display = "none"; });
  });
}

// series: [{ name, color, points:[{x,y}], lw, dash }]
function lineChartSVG(opts) {
  const W = 840, H = 420, m = { l: 64, r: 150, t: 18, b: 56 };
  const pw = W - m.l - m.r, ph = H - m.t - m.b;
  const series = (opts.series || []).filter(s => s.points && s.points.length);
  const xs = [], ys = [];
  series.forEach(s => s.points.forEach(p => { xs.push(p.x); ys.push(p.y); }));
  if (!xs.length) return `<p class="text-gray-500 text-sm">No data yet.</p>`;
  const xMin = Math.min(...xs), xMax = Math.max(...xs);
  const yT = _niceTicks(0, Math.max(...ys), 6);
  const sx = x => m.l + (xMax === xMin ? pw / 2 : (x - xMin) / (xMax - xMin) * pw);
  const sy = y => m.t + ph - (y / yT.hi) * ph;
  const chair = _crosshairDefs({ ml: m.l, mt: m.t, pw, ph, xmin: xMin, xmax: xMax, yhi: yT.hi, xtype: opts.xtype || (opts.xfmt ? "time" : "linear"), yunit: opts.yunit || "h" });
  let g = `<svg viewBox="0 0 ${W} ${H}" width="100%" style="display:block;background:#ffffff" font-family="Helvetica,Arial,sans-serif"${chair.attrs}>`;
  g += `<rect x="${m.l}" y="${m.t}" width="${pw}" height="${ph}" fill="#ffffff"/>`;
  // y grid + ticks
  yT.ticks.forEach(t => {
    const y = sy(t);
    g += `<line x1="${m.l}" y1="${y}" x2="${m.l + pw}" y2="${y}" stroke="#e6e6e6" stroke-width="1"/>`;
    g += `<line x1="${m.l - 4}" y1="${y}" x2="${m.l}" y2="${y}" stroke="#333" stroke-width="1"/>`;
    g += `<text x="${m.l - 8}" y="${y + 3.5}" text-anchor="end" font-size="11" fill="#333">${_fmtNum(t)}</text>`;
  });
  // x grid + ticks (6 evenly spaced)
  const nxt = 6;
  for (let i = 0; i < nxt; i++) {
    const xv = xMin + (xMax - xMin) * i / (nxt - 1);
    const x = sx(xv);
    g += `<line x1="${x}" y1="${m.t}" x2="${x}" y2="${m.t + ph}" stroke="#f0f0f0" stroke-width="1"/>`;
    g += `<line x1="${x}" y1="${m.t + ph}" x2="${x}" y2="${m.t + ph + 4}" stroke="#333" stroke-width="1"/>`;
    const lbl = opts.xfmt ? opts.xfmt(xv) : _fmtNum(xv);
    g += `<text x="${x}" y="${m.t + ph + 18}" text-anchor="middle" font-size="11" fill="#333">${_esc(lbl)}</text>`;
  }
  // frame (spines)
  g += `<rect x="${m.l}" y="${m.t}" width="${pw}" height="${ph}" fill="none" stroke="#333" stroke-width="1.2"/>`;
  // axis labels
  if (opts.xLabel) g += `<text x="${m.l + pw / 2}" y="${H - 6}" text-anchor="middle" font-size="12" fill="#222">${_esc(opts.xLabel)}</text>`;
  if (opts.yLabel) g += `<text x="14" y="${m.t + ph / 2}" text-anchor="middle" font-size="12" fill="#222" transform="rotate(-90 14 ${m.t + ph / 2})">${_esc(opts.yLabel)}</text>`;
  // data lines
  series.forEach(s => {
    const d = s.points.map((p, i) => `${i ? "L" : "M"}${sx(p.x).toFixed(1)} ${sy(p.y).toFixed(1)}`).join(" ");
    g += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.lw || 1.8}"${s.dash ? ` stroke-dasharray="${s.dash}"` : ""}/>`;
  });
  // legend
  let ly = m.t + 8;
  series.forEach(s => {
    const lx = m.l + pw + 16;
    g += `<line x1="${lx}" y1="${ly}" x2="${lx + 20}" y2="${ly}" stroke="${s.color}" stroke-width="${s.lw || 1.8}"${s.dash ? ` stroke-dasharray="${s.dash}"` : ""}/>`;
    g += `<text x="${lx + 26}" y="${ly + 3.5}" font-size="11" fill="#222">${_esc(s.name)}</text>`;
    ly += 18;
  });
  return g + chair.group + "</svg>";
}

// bars: [{ label, value }]
function barChartSVG(opts) {
  const W = 840, H = 380, m = { l: 64, r: 24, t: 18, b: 56 };
  const pw = W - m.l - m.r, ph = H - m.t - m.b;
  const bars = opts.bars || [];
  if (!bars.length) return `<p class="text-gray-500 text-sm">No data yet.</p>`;
  const yT = _niceTicks(0, Math.max(...bars.map(b => b.value)), 6);
  const sy = y => m.t + ph - (y / yT.hi) * ph;
  const bw = pw / bars.length;
  const chair = _crosshairDefs({ ml: m.l, mt: m.t, pw, ph, xmin: 0, xmax: bars.length, yhi: yT.hi, xtype: "band", yunit: opts.yunit ?? "h", labels: bars.map(b => b.label) });
  let g = `<svg viewBox="0 0 ${W} ${H}" width="100%" style="display:block;background:#ffffff" font-family="Helvetica,Arial,sans-serif"${chair.attrs}>`;
  g += `<rect x="${m.l}" y="${m.t}" width="${pw}" height="${ph}" fill="#ffffff"/>`;
  yT.ticks.forEach(t => {
    const y = sy(t);
    g += `<line x1="${m.l}" y1="${y}" x2="${m.l + pw}" y2="${y}" stroke="#e6e6e6" stroke-width="1"/>`;
    g += `<line x1="${m.l - 4}" y1="${y}" x2="${m.l}" y2="${y}" stroke="#333" stroke-width="1"/>`;
    g += `<text x="${m.l - 8}" y="${y + 3.5}" text-anchor="end" font-size="11" fill="#333">${_fmtNum(t)}</text>`;
  });
  const skip = Math.ceil(bars.length / 14); // avoid crowded x labels
  bars.forEach((b, i) => {
    const x = m.l + i * bw + bw * 0.15, w = bw * 0.7, y = sy(b.value);
    const click = opts.barClick != null && b.key != null && b.value > 0
      ? ` onclick="${opts.barClick}(${b.key})" style="cursor:pointer"` : "";
    g += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${(m.t + ph - y).toFixed(1)}" fill="${opts.color || "#6366f1"}" stroke="#333" stroke-width="0.6"${click}/>`;
    // full-height transparent hit target for easier clicking
    if (click) g += `<rect x="${(m.l + i * bw).toFixed(1)}" y="${m.t}" width="${bw.toFixed(1)}" height="${ph}" fill="transparent"${click}/>`;
    if (i % skip === 0) g += `<text x="${(x + w / 2).toFixed(1)}" y="${m.t + ph + 16}" text-anchor="middle" font-size="10" fill="#333">${_esc(b.label)}</text>`;
  });
  g += `<rect x="${m.l}" y="${m.t}" width="${pw}" height="${ph}" fill="none" stroke="#333" stroke-width="1.2"/>`;
  if (opts.xLabel) g += `<text x="${m.l + pw / 2}" y="${H - 6}" text-anchor="middle" font-size="12" fill="#222">${_esc(opts.xLabel)}</text>`;
  if (opts.yLabel) g += `<text x="14" y="${m.t + ph / 2}" text-anchor="middle" font-size="12" fill="#222" transform="rotate(-90 14 ${m.t + ph / 2})">${_esc(opts.yLabel)}</text>`;
  return g + chair.group + "</svg>";
}

// Advanced stats: average session length across every (weekday, hour) slot —
// 168 bars, Mon 00:00 → Sun 23:00. Day-shaded blocks + weekday labels; the
// shared crosshair reads the exact slot + value on hover.
function weekHourChartSVG(opts) {
  const W = 1120, H = 400, m = { l: 64, r: 24, t: 18, b: 56 };
  const pw = W - m.l - m.r, ph = H - m.t - m.b;
  const bars = opts.bars || [];
  if (!bars.length) return `<p class="text-gray-500 text-sm">No data yet.</p>`;
  const yT = _niceTicks(0, Math.max(...bars.map(b => b.value)), 6);
  const sy = y => m.t + ph - (y / yT.hi) * ph;
  const bw = pw / bars.length;
  const DOW = opts.dayLabels || ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const chair = _crosshairDefs({ ml: m.l, mt: m.t, pw, ph, xmin: 0, xmax: bars.length, yhi: yT.hi, xtype: "band", yunit: opts.yunit || "h", labels: bars.map(b => b.label) });
  let g = `<svg viewBox="0 0 ${W} ${H}" width="100%" style="display:block;background:#ffffff" font-family="Helvetica,Arial,sans-serif"${chair.attrs}>`;
  g += `<rect x="${m.l}" y="${m.t}" width="${pw}" height="${ph}" fill="#ffffff"/>`;
  // alternate day-block shading to separate the seven days visually
  for (let d = 1; d < 7; d += 2) g += `<rect x="${(m.l + d * 24 * bw).toFixed(1)}" y="${m.t}" width="${(24 * bw).toFixed(1)}" height="${ph}" fill="#f5f5f2"/>`;
  yT.ticks.forEach(t => {
    const y = sy(t);
    g += `<line x1="${m.l}" y1="${y}" x2="${m.l + pw}" y2="${y}" stroke="#e6e6e6" stroke-width="1"/>`;
    g += `<line x1="${m.l - 4}" y1="${y}" x2="${m.l}" y2="${y}" stroke="#333" stroke-width="1"/>`;
    g += `<text x="${m.l - 8}" y="${y + 3.5}" text-anchor="end" font-size="11" fill="#333">${_fmtNum(t)}</text>`;
  });
  bars.forEach((b, i) => {
    if (b.value <= 0) return;
    const x = m.l + i * bw + bw * 0.08, w = bw * 0.84, y = sy(b.value);
    const click = opts.barClick != null && b.key != null ? ` onclick="${opts.barClick}(${b.key})" style="cursor:pointer"` : "";
    g += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(2)}" height="${(m.t + ph - y).toFixed(1)}" fill="${opts.color || "#8c9ae0"}"${click}/>`;
    // full-height transparent hit target for easier clicking on the thin bars
    if (click) g += `<rect x="${(m.l + i * bw).toFixed(1)}" y="${m.t}" width="${bw.toFixed(2)}" height="${ph}" fill="transparent"${click}/>`;
  });
  // day separators + weekday labels centered under each 24-hour block
  for (let d = 0; d < 7; d++) {
    if (d > 0) { const xs = m.l + d * 24 * bw; g += `<line x1="${xs.toFixed(1)}" y1="${m.t}" x2="${xs.toFixed(1)}" y2="${m.t + ph}" stroke="#cfcfcf" stroke-width="1"/>`; }
    g += `<text x="${(m.l + (d * 24 + 12) * bw).toFixed(1)}" y="${m.t + ph + 18}" text-anchor="middle" font-size="11" font-weight="700" fill="#333">${DOW[d]}</text>`;
  }
  g += `<rect x="${m.l}" y="${m.t}" width="${pw}" height="${ph}" fill="none" stroke="#333" stroke-width="1.2"/>`;
  if (opts.xLabel) g += `<text x="${m.l + pw / 2}" y="${H - 6}" text-anchor="middle" font-size="12" fill="#222">${_esc(opts.xLabel)}</text>`;
  if (opts.yLabel) g += `<text x="14" y="${m.t + ph / 2}" text-anchor="middle" font-size="12" fill="#222" transform="rotate(-90 14 ${m.t + ph / 2})">${_esc(opts.yLabel)}</text>`;
  return g + chair.group + "</svg>";
}

let _chartSessions = [];
let _advancedStatsOpen = false;   // Advanced Stats panel visibility (this page load only)
let _weekHourBars = null;         // cached [{key,day,hour,label,value}] for the weekday×hour chart
let _advDurationMode = "count";   // "count" = number of sessions, "cumulative" = total hours per bucket, "daypct" = % of days per daily-total bucket

// Shared drill-down panel for the by-hour and by-day+hour charts: lists the
// matching sessions with a count + average into the given detail element.
function _renderSessionDetail(elId, heading, emptyText, matches) {
  const el = document.getElementById(elId);
  if (!el) return;
  if (!matches.length) { el.innerHTML = `<p class="text-gray-500 text-sm">${emptyText}</p>`; return; }
  const avg = (matches.reduce((t, s) => t + s.duration_mins, 0) / matches.length / 60).toFixed(2);
  const rows = matches.map(s => {
    const color = SUBJECT_COLORS[s.subject] || "#6366f1";
    const d = new Date(s.started_at);
    const time = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
    const date = d.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
    const mins = s.duration_mins || 0;
    const dur = mins >= 60 ? `${Math.floor(mins / 60)}h ${Math.round(mins % 60)}m` : `${Math.round(mins)}m`;
    return `<div class="flex items-center gap-3 p-2 bg-gray-800 rounded-lg">
      <div class="w-1.5 h-6 rounded-full shrink-0" style="background:${color}"></div>
      <span class="text-sm font-mono w-16 shrink-0">${time}</span>
      <span class="text-sm flex-1 min-w-0 truncate">${_esc(s.subject)}${s.topic ? ` <span class="text-gray-500">· ${_esc(s.topic)}</span>` : ""}</span>
      <span class="text-xs text-gray-500 shrink-0">${date}</span>
      <span class="text-sm font-mono shrink-0">${dur}</span>
      <button onclick="openEditSession(${s.id})" class="text-gray-600 hover:text-indigo-400 transition text-base shrink-0" title="Edit">✎</button>
    </div>`;
  }).join("");
  el.innerHTML = `<div class="flex items-center justify-between mb-2">
      <h4 class="text-sm font-semibold">${heading} · ${matches.length} session${matches.length === 1 ? "" : "s"} · avg ${avg}h</h4>
      <button onclick="document.getElementById('${elId}').innerHTML=''" class="text-gray-500 hover:text-red-500 text-xs">clear ✕</button>
    </div>
    <div class="space-y-1.5 max-h-80 overflow-y-auto">${rows}</div>`;
}

function showSessionsAtHour(hour) {
  const hh = `${String(hour).padStart(2, "0")}:00`;
  const matches = _chartSessions
    .filter(s => new Date(s.started_at).getUTCHours() === hour)
    .sort((a, b) => new Date(b.started_at) - new Date(a.started_at));
  _renderSessionDetail("avgtime-detail", `Sessions starting in the ${hh} hour`, `No sessions started in the ${hh} hour.`, matches);
}

// Bar click on the advanced weekday×hour chart. key = weekday*24 + hour (0..167),
// weekday 0 = Monday to match the chart's Mon→Sun x-axis.
function showSessionsAtDayHour(key) {
  const day = Math.floor(key / 24), hour = key % 24;
  const DOW = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  const hh = `${String(hour).padStart(2, "0")}:00`;
  const matches = _chartSessions
    .filter(s => { const d = new Date(s.started_at); return ((d.getUTCDay() + 6) % 7) === day && d.getUTCHours() === hour; })
    .sort((a, b) => new Date(b.started_at) - new Date(a.started_at));
  _renderSessionDetail("avgtime-adv-detail", `${DOW[day]} in the ${hh} hour`, `No sessions on ${DOW[day]} in the ${hh} hour.`, matches);
}

// Session-length histogram in 15-minute buckets — returns either the count of
// sessions per bucket or the cumulative hours per bucket.
function _durationHistogram(mode) {
  const durs = _chartSessions.map(s => s.duration_mins || 0).filter(d => d > 0);
  if (!durs.length) return { bars: [], bucketMin: 15 };
  const bucketMin = 15;
  const nBuckets = Math.max(1, Math.ceil(Math.max(...durs) / bucketMin));
  const buckets = Array.from({ length: nBuckets }, () => ({ count: 0, sum: 0 }));
  durs.forEach(d => {
    const idx = Math.min(nBuckets - 1, Math.floor((d - 1e-9) / bucketMin));
    buckets[idx].count += 1;
    buckets[idx].sum += d / 60;
  });
  const fmt = m => m >= 60 ? (m % 60 ? `${Math.floor(m / 60)}h${m % 60}m` : `${m / 60}h`) : `${m}m`;
  const bars = buckets.map((b, i) => ({
    key: i,
    label: `${fmt(i * bucketMin)}–${fmt((i + 1) * bucketMin)}`,
    value: mode === "cumulative" ? +b.sum.toFixed(2) : b.count,
  }));
  return { bars, bucketMin };
}

// Daily-total histogram: buckets every day in the studied range (including
// zero-study days) by total hours studied that day, expressed as a % of all
// days — answers "what share of my days look like X hours of study?".
function _dayAmountHistogram() {
  if (!_chartSessions.length) return { bars: [], bucketMin: 30, totalDays: 0 };
  const DAY = 86400000;
  const dayKey = ms => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
  const totals = {};
  _chartSessions.forEach(s => {
    const k = dayKey(new Date(s.started_at).getTime());
    totals[k] = (totals[k] || 0) + (s.duration_mins || 0);
  });
  const firstDay = dayKey(new Date(_chartSessions[0].started_at).getTime());
  const lastDay = dayKey(new Date(_chartSessions[_chartSessions.length - 1].started_at).getTime());
  const dayMins = [];
  for (let t = firstDay; t <= lastDay; t += DAY) dayMins.push({ day: t, mins: totals[t] || 0 });
  const bucketMin = 30;
  const nBuckets = Math.max(1, Math.ceil(Math.max(...dayMins.map(d => d.mins)) / bucketMin));
  const buckets = Array.from({ length: nBuckets }, () => ({ count: 0, days: [] }));
  dayMins.forEach(d => {
    const idx = Math.min(nBuckets - 1, Math.floor(d.mins / bucketMin));
    buckets[idx].count += 1;
    buckets[idx].days.push(d.day);
  });
  const fmt = m => m >= 60 ? (m % 60 ? `${Math.floor(m / 60)}h${m % 60}m` : `${m / 60}h`) : `${m}m`;
  const totalDays = dayMins.length;
  const bars = buckets.map((b, i) => ({
    key: i,
    label: `${fmt(i * bucketMin)}–${fmt((i + 1) * bucketMin)}`,
    value: totalDays ? +((b.count / totalDays) * 100).toFixed(1) : 0,
    days: b.days,
  }));
  return { bars, bucketMin, totalDays };
}

function toggleAdvDurationMode() {
  _advDurationMode = _advDurationMode === "count" ? "cumulative" : _advDurationMode === "cumulative" ? "daypct" : "count";
  renderAdvancedStats();
}

function showSessionsInDurationBucket(key) {
  const { bucketMin } = _durationHistogram(_advDurationMode);
  const lo = key * bucketMin, hi = (key + 1) * bucketMin;
  const fmt = m => m >= 60 ? (m % 60 ? `${Math.floor(m / 60)}h${m % 60}m` : `${m / 60}h`) : `${m}m`;
  const matches = _chartSessions
    .filter(s => s.duration_mins > lo - 1e-9 && s.duration_mins <= hi + 1e-9 && s.duration_mins > 0)
    .sort((a, b) => new Date(b.started_at) - new Date(a.started_at));
  _renderSessionDetail("avgtime-adv-dur-detail", `Sessions ${fmt(lo)}–${fmt(hi)} long`, `No sessions in the ${fmt(lo)}–${fmt(hi)} bucket.`, matches);
}

// Bar click on the daily-amount histogram: lists the individual days that
// fell in the clicked bucket, each with its total hours studied.
function showDaysInAmountBucket(key) {
  const { bars } = _dayAmountHistogram();
  const bucket = bars[key];
  const el = document.getElementById("avgtime-adv-dur-detail");
  if (!el) return;
  if (!bucket || !bucket.days.length) { el.innerHTML = `<p class="text-gray-500 text-sm">No days in this range.</p>`; return; }
  const totals = {};
  _chartSessions.forEach(s => {
    const d = new Date(s.started_at);
    const k = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    totals[k] = (totals[k] || 0) + (s.duration_mins || 0);
  });
  const days = bucket.days.slice().sort((a, b) => b - a);
  const rows = days.map(day => {
    const mins = totals[day] || 0;
    const dur = mins >= 60 ? `${Math.floor(mins / 60)}h ${Math.round(mins % 60)}m` : `${Math.round(mins)}m`;
    const date = new Date(day).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
    return `<div class="flex items-center gap-3 p-2 bg-gray-800 rounded-lg">
      <span class="text-sm flex-1 min-w-0 truncate">${_esc(date)}</span>
      <span class="text-sm font-mono shrink-0">${dur}</span>
    </div>`;
  }).join("");
  el.innerHTML = `<div class="flex items-center justify-between mb-2">
      <h4 class="text-sm font-semibold">${_esc(bucket.label)} studied · ${days.length} day${days.length === 1 ? "" : "s"} · ${bucket.value}% of days</h4>
      <button onclick="document.getElementById('avgtime-adv-dur-detail').innerHTML=''" class="text-gray-500 hover:text-red-500 text-xs">clear ✕</button>
    </div>
    <div class="space-y-1.5 max-h-80 overflow-y-auto">${rows}</div>`;
}

// Toggle the Advanced Stats panel (weekday×hour chart) under the by-hour chart.
function toggleAdvancedStats() {
  _advancedStatsOpen = !_advancedStatsOpen;
  const host = document.getElementById("avgtime-advanced");
  const btn = document.getElementById("avgtime-adv-btn");
  if (host) host.style.display = _advancedStatsOpen ? "" : "none";
  if (btn) {
    btn.classList.toggle("btn-primary", _advancedStatsOpen);
    btn.classList.toggle("btn-secondary", !_advancedStatsOpen);
    btn.textContent = _advancedStatsOpen ? "Hide advanced stats" : "Advanced stats";
  }
  if (_advancedStatsOpen) renderAdvancedStats();
}

function renderAdvancedStats() {
  const host = document.getElementById("avgtime-advanced");
  if (!host) return;
  if (!_weekHourBars || !_weekHourBars.some(b => b.value > 0)) {
    host.innerHTML = `<p class="text-gray-500 text-sm">No completed sessions yet.</p>`;
    return;
  }
  const mode = _advDurationMode;
  let durBars, durOpts, durClick, modeLabel, sectionTitle;
  if (mode === "daypct") {
    durBars = _dayAmountHistogram().bars;
    durOpts = { yLabel: "% of days", xLabel: "Hours studied that day", color: "#6366f1", yunit: "%" };
    durClick = "showDaysInAmountBucket";
    modeLabel = "amount studied per day";
    sectionTitle = "Daily Study Amount Distribution";
  } else {
    const isCum = mode === "cumulative";
    durBars = _durationHistogram(mode).bars;
    durOpts = { yLabel: isCum ? "Cumulative hours" : "Number of sessions", xLabel: "Session length", color: isCum ? "#f59e0b" : "#10b981", yunit: isCum ? "h" : "" };
    durClick = "showSessionsInDurationBucket";
    modeLabel = isCum ? "cumulative time" : "number of sessions";
    sectionTitle = "Session Length Distribution";
  }
  const durChart = durBars.length
    ? barChartSVG({ bars: durBars, barClick: durClick, ...durOpts })
    : `<p class="text-gray-500 text-sm">No completed sessions yet.</p>`;
  host.innerHTML =
    `<h4 class="section-title" style="margin-bottom:0.5rem">Avg Session Length by Day &amp; Hour</h4>
     <div class="overflow-x-auto"><div style="min-width:820px">${weekHourChartSVG({ bars: _weekHourBars, yLabel: "Avg hours / session", xLabel: "Day of week / hour of day (Mon 00:00 → Sun 23:00)", color: "#8c9ae0", barClick: "showSessionsAtDayHour" })}</div></div>
     <div id="avgtime-adv-detail" class="mt-4"></div>
     <div style="border-top:1px solid var(--line);margin-top:1.25rem;padding-top:1rem">
       <div class="flex items-center justify-between gap-3 mb-3">
         <h4 class="section-title mb-0">${sectionTitle}</h4>
         <button onclick="toggleAdvDurationMode()" class="btn-secondary" style="padding:0.35rem 0.75rem">
           Showing: ${modeLabel} · switch
         </button>
       </div>
       <div class="overflow-x-auto">${durChart}</div>
       <div id="avgtime-adv-dur-detail" class="mt-4"></div>
     </div>`;
  attachCrosshairs(host);
}

// bars: [{ x, value }] (time-positioned)  series: [{ name, color, points:[{x,y}], lw, dash }]
function barLineChartSVG(opts) {
  const W = 840, H = 420, m = { l: 64, r: 150, t: 18, b: 56 };
  const pw = W - m.l - m.r, ph = H - m.t - m.b;
  const bars = opts.bars || [];
  const series = (opts.series || []).filter(s => s.points && s.points.length);
  const xs = [], ys = [0];
  bars.forEach(b => { xs.push(b.x); ys.push(b.value); });
  series.forEach(s => s.points.forEach(p => { xs.push(p.x); ys.push(p.y); }));
  if (!xs.length) return `<p class="text-gray-500 text-sm">No data yet.</p>`;
  const xMin = Math.min(...xs), xMax = Math.max(...xs);
  const yT = opts.yStep ? _fixedTicks(0, Math.max(...ys), opts.yStep) : _niceTicks(0, Math.max(...ys), 6);
  const sx = x => m.l + (xMax === xMin ? pw / 2 : (x - xMin) / (xMax - xMin) * pw);
  const sy = y => m.t + ph - (y / yT.hi) * ph;
  const chair = _crosshairDefs({ ml: m.l, mt: m.t, pw, ph, xmin: xMin, xmax: xMax, yhi: yT.hi, xtype: opts.xtype || (opts.xfmt ? "time" : "linear"), yunit: opts.yunit || "h" });
  let g = `<svg viewBox="0 0 ${W} ${H}" width="100%" style="display:block;background:#ffffff" font-family="Helvetica,Arial,sans-serif"${chair.attrs}>`;
  g += `<rect x="${m.l}" y="${m.t}" width="${pw}" height="${ph}" fill="#ffffff"/>`;
  yT.ticks.forEach(t => {
    const y = sy(t);
    g += `<line x1="${m.l}" y1="${y}" x2="${m.l + pw}" y2="${y}" stroke="#e6e6e6" stroke-width="1"/>`;
    g += `<line x1="${m.l - 4}" y1="${y}" x2="${m.l}" y2="${y}" stroke="#333" stroke-width="1"/>`;
    g += `<text x="${m.l - 8}" y="${y + 3.5}" text-anchor="end" font-size="11" fill="#333">${_fmtNum(t)}</text>`;
  });
  for (let i = 0; i < 6; i++) {
    const xv = xMin + (xMax - xMin) * i / 5, x = sx(xv);
    g += `<line x1="${x}" y1="${m.t}" x2="${x}" y2="${m.t + ph}" stroke="#f0f0f0" stroke-width="1"/>`;
    g += `<line x1="${x}" y1="${m.t + ph}" x2="${x}" y2="${m.t + ph + 4}" stroke="#333" stroke-width="1"/>`;
    const lbl = opts.xfmt ? opts.xfmt(xv) : _fmtNum(xv);
    g += `<text x="${x}" y="${m.t + ph + 18}" text-anchor="middle" font-size="11" fill="#333">${_esc(lbl)}</text>`;
  }
  const span = bars.length > 1 ? pw / (bars.length - 1) : pw;
  const bw = Math.max(1, span * 0.8);
  bars.forEach(b => {
    if (b.value <= 0) return;
    const x = sx(b.x), y = sy(b.value);
    g += `<rect x="${(x - bw / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${(m.t + ph - y).toFixed(1)}" fill="${opts.barColor || "#cbd5e1"}" stroke="#94a3b8" stroke-width="0.3"/>`;
  });
  // overlay bars (e.g. selected subject's portion of each day), drawn from baseline up
  if (opts.overlayBars) {
    opts.overlayBars.forEach(b => {
      if (b.value <= 0) return;
      const x = sx(b.x), y = sy(b.value);
      g += `<rect x="${(x - bw / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${(m.t + ph - y).toFixed(1)}" fill="${opts.overlayColor || "#8c9ae0"}" stroke="#666" stroke-width="0.3"/>`;
    });
  }
  g += `<rect x="${m.l}" y="${m.t}" width="${pw}" height="${ph}" fill="none" stroke="#333" stroke-width="1.2"/>`;
  if (opts.xLabel) g += `<text x="${m.l + pw / 2}" y="${H - 6}" text-anchor="middle" font-size="12" fill="#222">${_esc(opts.xLabel)}</text>`;
  if (opts.yLabel) g += `<text x="14" y="${m.t + ph / 2}" text-anchor="middle" font-size="12" fill="#222" transform="rotate(-90 14 ${m.t + ph / 2})">${_esc(opts.yLabel)}</text>`;
  series.forEach(s => {
    const d = s.points.map((p, i) => `${i ? "L" : "M"}${sx(p.x).toFixed(1)} ${sy(p.y).toFixed(1)}`).join(" ");
    g += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.lw || 1.8}"${s.dash ? ` stroke-dasharray="${s.dash}"` : ""}/>`;
  });
  let ly = m.t + 8;
  const lx = m.l + pw + 16;
  g += `<rect x="${lx}" y="${ly - 7}" width="14" height="11" fill="${opts.barColor || "#cbd5e1"}" stroke="#94a3b8" stroke-width="0.5"/>`;
  g += `<text x="${lx + 20}" y="${ly + 3}" font-size="11" fill="#222">${_esc(opts.barLabel || "Daily")}</text>`;
  ly += 18;
  if (opts.overlayBars && opts.overlayLabel) {
    g += `<rect x="${lx}" y="${ly - 7}" width="14" height="11" fill="${opts.overlayColor || "#8c9ae0"}" stroke="#666" stroke-width="0.5"/>`;
    g += `<text x="${lx + 20}" y="${ly + 3}" font-size="11" fill="#222">${_esc(opts.overlayLabel)}</text>`;
    ly += 18;
  }
  series.forEach(s => {
    g += `<line x1="${lx}" y1="${ly}" x2="${lx + 20}" y2="${ly}" stroke="${s.color}" stroke-width="${s.lw || 1.8}"${s.dash ? ` stroke-dasharray="${s.dash}"` : ""}/>`;
    g += `<text x="${lx + 26}" y="${ly + 3.5}" font-size="11" fill="#222">${_esc(s.name)}</text>`;
    ly += 18;
  });
  return g + chair.group + "</svg>";
}

// Streak over the moving averages: a day "counts" when the 7-day MA sits above
// the 30-day MA. Returns the trailing run up to the most recent day (current),
// the longest run ever (best), and the best run achieved before the current one
// began (previousBest — the record the current streak is chasing / has beaten).
function maStreak(ma7, ma30) {
  const EPS = 1e-9;                     // ignore floating-point noise where the lines touch
  const above = ma7.map((p, i) => p.y - ma30[i].y > EPS);
  let best = 0, run = 0;
  above.forEach(a => { if (a) { run++; if (run > best) best = run; } else run = 0; });
  let current = 0;
  for (let i = above.length - 1; i >= 0; i--) { if (above[i]) current++; else break; }
  // Best run among the days before the current streak began.
  let previousBest = 0; run = 0;
  for (let i = 0; i < above.length - current; i++) {
    if (above[i]) { run++; if (run > previousBest) previousBest = run; } else run = 0;
  }
  return { current, best, previousBest };
}

// liveOnly (per-minute tick while a timer runs): redraw only the cumulative +
// daily charts, which the running session feeds into. Leaves the avg-by-hour
// chart and its open detail panel untouched.
async function loadStudyCharts({ liveOnly = false } = {}) {
  const cumHost = document.getElementById("cumulative-chart");
  const avgHost = document.getElementById("avgtime-chart");
  if (!cumHost || !avgHost) return;
  try {
    const sessions = (await api("/api/sessions?limit=100000"))
      .filter(s => s.ended_at && s.duration_mins > 0 && s.started_at)
      .sort((a, b) => new Date(a.started_at) - new Date(b.started_at));
    _allSessions = sessions;
    _setupDateRangeSlider(sessions);
    renderStudyCharts({ liveOnly });
  } catch (e) {
    cumHost.innerHTML = `<p class="text-gray-500 text-sm">Could not load charts.</p>`;
  }
}

// Renders every Timer-tab chart from _allSessions, narrowed to the date range
// currently selected on the slider. Called on fresh data (loadStudyCharts) and
// again, with no re-fetch, whenever the slider moves.
function renderStudyCharts({ liveOnly = false } = {}) {
  const cumHost = document.getElementById("cumulative-chart");
  const avgHost = document.getElementById("avgtime-chart");
  if (!cumHost || !avgHost) return;
  try {
    const DAY = 86400000;
    const inRange = s => {
      if (!_dateBounds || !_dateSel) return true;
      const k = _dayKeyOf(new Date(s.started_at).getTime());
      const lo = _dateBounds.minDay + _dateSel.minIdx * DAY;
      const hi = _dateBounds.minDay + _dateSel.maxIdx * DAY;
      return k >= lo && k <= hi;
    };
    const sessions = _allSessions.filter(inRange);
    _chartSessions = sessions;
    // Fold the running timer in as a synthetic session so the cumulative + daily
    // totals grow live; completed-only `sessions` still drives the avg-by-hour chart.
    const live = liveChartSession();
    const chartSessions = live && inRange(live)
      ? [...sessions, live].sort((a, b) => new Date(a.started_at) - new Date(b.started_at))
      : sessions;
    const detail = document.getElementById("avgtime-detail");
    if (detail && !liveOnly) detail.innerHTML = "";
    if (!chartSessions.length) {
      cumHost.innerHTML = `<p class="text-gray-500 text-sm">No sessions yet.</p>`;
      avgHost.innerHTML = "";
      const streakHost = document.getElementById("daily-streak");
      if (streakHost) { streakHost.className = "streak"; streakHost.innerHTML = ""; }
      return;
    }
    // Cumulative hours over time, per subject + total
    const bySubject = {};
    const totalPts = [];
    let total = 0;
    chartSessions.forEach(s => {
      const x = new Date(s.started_at).getTime();
      const hrs = s.duration_mins / 60;
      (bySubject[s.subject] = bySubject[s.subject] || { run: 0, points: [] });
      bySubject[s.subject].run += hrs;
      bySubject[s.subject].points.push({ x, y: bySubject[s.subject].run });
      total += hrs;
      totalPts.push({ x, y: total });
    });
    const sel = _selectedSubject;
    const series = Object.keys(bySubject).sort().map(subj => {
      const isSel = sel && subj === sel;
      const dim = sel && subj !== sel;
      return {
        name: subj,
        color: dim ? "#d9d9d9" : (SUBJECT_COLORS[subj] || "#9ca3af"),
        lw: isSel ? 3 : (dim ? 1 : 1.6),
        points: bySubject[subj].points,
      };
    });
    series.push({ name: "Total", color: "#9ca3af", lw: 1, points: totalPts });
    const xfmt = ms => new Date(ms).toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" });
    cumHost.innerHTML = lineChartSVG({ series, yLabel: "Cumulative hours", xLabel: "Date", xfmt });

    // Average session length grouped by start hour of day (completed sessions only)
    if (!liveOnly) {
      if (!sessions.length) {
        avgHost.innerHTML = "";
        _weekHourBars = null;
      } else {
        const buckets = {};
        sessions.forEach(s => {
          const h = new Date(s.started_at).getUTCHours();
          (buckets[h] = buckets[h] || { sum: 0, n: 0 });
          buckets[h].sum += s.duration_mins / 60;
          buckets[h].n += 1;
        });
        const presentHours = Object.keys(buckets).map(Number);
        const hMin = Math.min(...presentHours), hMax = Math.max(...presentHours);
        const bars = [];
        for (let h = hMin; h <= hMax; h++) {
          bars.push({
            key: h,
            label: `${String(h).padStart(2, "0")}:00`,
            value: buckets[h] ? +(buckets[h].sum / buckets[h].n).toFixed(2) : 0,
          });
        }
        avgHost.innerHTML = barChartSVG({ bars, yLabel: "Avg hours / session", xLabel: "Start time of day", color: "#8c9ae0", barClick: "showSessionsAtHour" });

        // Advanced stats data: avg session length in each of the 168 (weekday, hour)
        // slots, weekday 0 = Monday. Same metric as above, split by day of week.
        const DOW = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
        const wh = Array.from({ length: 168 }, () => ({ sum: 0, n: 0 }));
        sessions.forEach(s => {
          const d = new Date(s.started_at);
          const idx = ((d.getUTCDay() + 6) % 7) * 24 + d.getUTCHours();
          wh[idx].sum += s.duration_mins / 60;
          wh[idx].n += 1;
        });
        _weekHourBars = wh.map((b, idx) => {
          const day = Math.floor(idx / 24), hour = idx % 24;
          return { key: idx, day, hour, label: `${DOW[day]} ${String(hour).padStart(2, "0")}:00`, value: b.n ? +(b.sum / b.n).toFixed(2) : 0 };
        });
      }
      if (_advancedStatsOpen) renderAdvancedStats();   // keep the open panel in sync with fresh data
    }

    // Time studied per day (bars) + 7/30-day moving averages + cumulative average
    const dailyHost = document.getElementById("daily-chart");
    if (dailyHost) {
      const DAY = 86400000;
      const dayKey = ms => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
      const totals = {};
      const selDay = {};
      chartSessions.forEach(s => {
        const k = dayKey(new Date(s.started_at).getTime());
        totals[k] = (totals[k] || 0) + s.duration_mins / 60;
        if (sel && s.subject === sel) selDay[k] = (selDay[k] || 0) + s.duration_mins / 60;
      });
      const firstDay = dayKey(new Date(chartSessions[0].started_at).getTime());
      const lastDay = dayKey(new Date(chartSessions[chartSessions.length - 1].started_at).getTime());
      const days = [];
      for (let t = firstDay; t <= lastDay; t += DAY) days.push({ x: t, total: +(totals[t] || 0).toFixed(3) });
      const trailingAvg = (i, w) => {
        let sum = 0, n = 0;
        for (let j = Math.max(0, i - w + 1); j <= i; j++) { sum += days[j].total; n++; }
        return sum / n;
      };
      let cum = 0;
      const ma7 = [], ma30 = [], cumAvg = [];
      days.forEach((d, i) => {
        cum += d.total;
        ma7.push({ x: d.x, y: trailingAvg(i, 7) });
        ma30.push({ x: d.x, y: trailingAvg(i, 30) });
        cumAvg.push({ x: d.x, y: cum / (i + 1) });
      });
      updateDailyGradient();
      const xfmtDay = ms => new Date(ms).toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" });
      dailyHost.innerHTML = barLineChartSVG({
        bars: days.map(d => ({ x: d.x, value: d.total })),
        barColor: sel ? "#dcdcd2" : "#b3bd95", barLabel: sel ? "All subjects" : "Daily hours",
        overlayBars: sel ? days.map(d => ({ x: d.x, value: +(selDay[d.x] || 0).toFixed(3) })) : null,
        overlayColor: SUBJECT_COLORS[sel] || "#8c9ae0",
        overlayLabel: sel,
        series: [
          { name: "7-day avg", color: "#0000ee", lw: 1.8, points: ma7 },
          { name: "30-day avg", color: "#8e8a25", lw: 1.8, points: ma30 },
          { name: "Cumulative avg", color: "#9ca3af", lw: 1, points: cumAvg },
        ],
        yLabel: "Hours", xLabel: "Date", xfmt: xfmtDay, yStep: 1,
      });
      // Streak: consecutive days the 7-day moving average sits above the 30-day.
      // Blue dot = live streak; green dot = that streak is a new record.
      const streakHost = document.getElementById("daily-streak");
      if (streakHost) {
        const { current, best, previousBest } = maStreak(ma7, ma30);
        const unit = n => (n === 1 ? "day" : "days");
        const record = current > 0 && current === best;
        let line1;
        if (record) {
          line1 = `<span class="streak-num">${current}</span> day streak · new record`;
        } else if (current > 0) {
          line1 = `<span class="streak-num">${current}</span> day streak`;
        } else if (best > 0) {
          line1 = `No active streak`;
        } else {
          line1 = `No streak yet`;
        }
        const prev = previousBest > 0 ? `<span class="streak-num">${previousBest}</span> ${unit(previousBest)}` : `none`;
        streakHost.className = "streak" + (record ? " streak-record" : current > 0 ? " streak-on" : "");
        streakHost.title = "Consecutive days the 7-day moving average is above the 30-day moving average";
        streakHost.innerHTML =
          `<div class="streak-line"><span class="streak-dot"></span> ${line1}</div>
           <div class="streak-sub">Previous best: ${prev}</div>`;
      }
    }
    attachCrosshairs();   // (re)wire the live mouse crosshair on the freshly rendered charts
  } catch (e) {
    cumHost.innerHTML = `<p class="text-gray-500 text-sm">Could not load charts.</p>`;
  }
}

// ── Marks ─────────────────────────────────────────────────────────
const MARKS_KEY = "marksData";          // offline cache only
let _marksData = {};                     // in-memory; source of truth is the DB (/api/marks)
let _marksSaveTimer = null;
function _slug(s) { return String(s).replace(/[^a-zA-Z0-9]/g, "_"); }

// Debounced persist to the database (+ local cache for offline)
function marksPersist() {
  try { localStorage.setItem(MARKS_KEY, JSON.stringify(_marksData)); } catch {}
  clearTimeout(_marksSaveTimer);
  _marksSaveTimer = setTimeout(() => {
    api("/api/marks", "PUT", _marksData).catch(() => {});
  }, 500);
}

function _subjectMarks(data, subj) {
  if (!data[subj]) {
    data[subj] = {
      goal: "", internalWeight: 50,
      tasks: [{ mark: "", weight: "" }, { mark: "", weight: "" }, { mark: "", weight: "" }, { mark: "", weight: "" }],
      parts: [],
    };
  }
  return data[subj];
}

async function loadMarks() {
  const host = document.getElementById("marks-container");
  if (!host) return;
  if (!subjects.length) { host.innerHTML = `<p class="text-gray-500 text-sm">No subjects configured.</p>`; return; }
  let local = {};
  try { local = JSON.parse(localStorage.getItem(MARKS_KEY)) || {}; } catch {}
  try {
    const res = await api("/api/marks");
    const server = (res && res.data) || {};
    // prefer server; fall back to (and migrate) any existing local data
    _marksData = Object.keys(server).length ? server : local;
  } catch {
    _marksData = local;
  }
  renderMarks();
}

function renderMarks() {
  const host = document.getElementById("marks-container");
  if (!host) return;
  host.innerHTML = subjects.map(s => marksSubjectHTML(_subjectMarks(_marksData, s.name), s.name, s.color || "#8c9ae0")).join("");
  marksPersist();
  subjects.forEach(s => recomputeSubject(s.name));
}

function marksSubjectHTML(m, subj, color) {
  const sg = _slug(subj);
  const esc = v => String(v == null ? "" : v).replace(/"/g, "&quot;");
  const head = m.tasks.map((t, i) => `<th>AST${i + 1}</th>`).join("");
  const cell = (kind, i, val) => `<td><input class="marks-cell" inputmode="decimal" data-subject="${esc(subj)}" data-kind="${kind}" data-idx="${i}" value="${esc(val)}" oninput="marksInput(this)"></td>`;
  const markR = m.tasks.map((t, i) => cell("task-mark", i, t.mark)).join("");
  const weightR = m.tasks.map((t, i) => cell("task-weight", i, t.weight)).join("");
  const mwR = m.tasks.map((t, i) => `<td><span id="mw_${sg}_${i}" class="marks-comp"></span></td>`).join("");

  const partsHead = m.parts.map((p, i) => `<th><input class="marks-cell" style="text-align:center" data-subject="${esc(subj)}" data-kind="part-name" data-idx="${i}" value="${esc(p.name)}" oninput="marksInput(this)" placeholder="Part ${i + 1}"></th>`).join("");
  const possR = m.parts.map((p, i) => cell("part-possible", i, p.possible)).join("");
  const gotR = m.parts.map((p, i) => cell("part-got", i, p.got)).join("");

  return `<div class="card">
    <div class="flex items-center gap-2 mb-3">
      <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background:${color}"></span>
      <h3 style="font-family:var(--font-display);font-weight:900;font-size:1.05rem">${subj}</h3>
    </div>
    <div class="overflow-x-auto">
      <table class="marks-table">
        <tr><th class="rowlabel">Assessment</th>${head}
          <th rowspan="4" style="border:none;background:transparent;padding-left:12px;vertical-align:top;text-align:left">
            <button class="btn-secondary" style="padding:2px 8px" onclick="marksAddTask('${esc(subj)}')">+ Task</button><br>
            <button class="btn-secondary" style="padding:2px 8px;margin-top:4px" onclick="marksDelTask('${esc(subj)}')">− Task</button>
          </th></tr>
        <tr><td class="rowlabel">Mark</td>${markR}</tr>
        <tr><td class="rowlabel">Weighting</td>${weightR}</tr>
        <tr><td class="rowlabel">Mark × Weight</td>${mwR}</tr>
      </table>
    </div>
    <div class="flex flex-wrap gap-4 mt-4 items-end">
      <div><div class="label">Internal Mark</div><div id="internal_${sg}" class="marks-summary"></div></div>
      <div><div class="label">Needed HSC Mark</div><div id="needed_${sg}" class="marks-summary marks-needed"></div></div>
      <div><div class="label">Goal (Total Avg)</div><input class="text-input" style="width:90px" inputmode="decimal" data-subject="${esc(subj)}" data-kind="goal" value="${esc(m.goal)}" oninput="marksInput(this)"></div>
      <div><div class="label">Internal Weight %</div><input class="text-input" style="width:90px" inputmode="decimal" data-subject="${esc(subj)}" data-kind="iw" value="${esc(m.internalWeight)}" oninput="marksInput(this)"></div>
      <div><div class="label">External Weight %</div><div class="marks-summary"><span id="ew_${sg}">${100 - (parseFloat(m.internalWeight) || 0)}</span></div></div>
    </div>
    <div class="mt-5">
      <div class="flex items-center justify-between mb-2">
        <div class="label" style="margin:0">Where can I lose marks?</div>
        <div class="flex gap-2">
          <button class="btn-secondary" style="padding:2px 8px" onclick="marksAddPart('${esc(subj)}')">+ Part</button>
          <button class="btn-secondary" style="padding:2px 8px" onclick="marksDelPart('${esc(subj)}')">− Part</button>
        </div>
      </div>
      ${m.parts.length ? `<div class="overflow-x-auto"><table class="marks-table">
        <tr><th class="rowlabel">Part</th>${partsHead}<th>Total</th></tr>
        <tr><td class="rowlabel">Possible</td>${possR}<td><span id="ptot_poss_${sg}" class="marks-comp"></span></td></tr>
        <tr><td class="rowlabel">What I'm getting</td>${gotR}<td><span id="ptot_got_${sg}" class="marks-comp"></span></td></tr>
      </table></div>` : `<p class="text-xs" style="color:var(--ink-faint)">No parts yet — add exam parts (e.g. MCQs, Essay, Short Answer).</p>`}
    </div>
  </div>`;
}

function recomputeSubject(subj) {
  const m = _marksData[subj];
  if (!m) return;
  const sg = _slug(subj);
  let internal = 0;
  m.tasks.forEach((t, i) => {
    const mark = parseFloat(t.mark) || 0, w = parseFloat(t.weight) || 0;
    const mw = mark * w / 100;
    internal += mw;
    const c = document.getElementById(`mw_${sg}_${i}`);
    if (c) c.textContent = (t.mark === "" && t.weight === "") ? "" : mw.toFixed(2);
  });
  const intCell = document.getElementById(`internal_${sg}`);
  if (intCell) intCell.textContent = internal ? internal.toFixed(2) : "—";
  const iw = (parseFloat(m.internalWeight) || 0) / 100, ew = 1 - iw;
  const goal = parseFloat(m.goal);
  const needCell = document.getElementById(`needed_${sg}`);
  if (needCell) needCell.textContent = (!isNaN(goal) && ew > 0) ? Math.round((goal - iw * internal) / ew) : "—";
  let poss = 0, got = 0;
  m.parts.forEach(p => { poss += parseFloat(p.possible) || 0; got += parseFloat(p.got) || 0; });
  const pp = document.getElementById(`ptot_poss_${sg}`); if (pp) pp.textContent = poss || "";
  const pg = document.getElementById(`ptot_got_${sg}`); if (pg) pg.textContent = got || "";
}

function marksInput(el) {
  const subj = el.dataset.subject, kind = el.dataset.kind, idx = el.dataset.idx, v = el.value;
  const m = _subjectMarks(_marksData, subj);
  if (kind === "task-mark") m.tasks[idx].mark = v;
  else if (kind === "task-weight") m.tasks[idx].weight = v;
  else if (kind === "goal") m.goal = v;
  else if (kind === "iw") {
    m.internalWeight = v;
    const ext = document.getElementById(`ew_${_slug(subj)}`);
    if (ext) ext.textContent = 100 - (parseFloat(v) || 0);
  }
  else if (kind === "part-name") m.parts[idx].name = v;
  else if (kind === "part-possible") m.parts[idx].possible = v;
  else if (kind === "part-got") m.parts[idx].got = v;
  marksPersist();
  recomputeSubject(subj);
}

// Arrow-key / Enter navigation between marks cells
function marksKeyNav(e) {
  const el = e.target;
  if (!el.classList || !el.classList.contains("marks-cell")) return;
  if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter"].includes(e.key)) return;
  const cell = el.closest("td,th"), row = el.closest("tr"), table = el.closest("table");
  if (!cell || !row || !table) return;
  const col = cell.cellIndex;
  const rows = Array.from(table.rows);
  const ri = rows.indexOf(row);
  const focusCell = (c) => {
    const inp = c && c.querySelector("input.marks-cell");
    if (inp) { inp.focus(); inp.select(); return true; }
    return false;
  };
  const vert = (dir) => {
    for (let r = ri + dir; r >= 0 && r < rows.length; r += dir) if (focusCell(rows[r].cells[col])) return true;
    return false;
  };
  const horiz = (dir) => {
    const cells = Array.from(row.cells);
    for (let i = col + dir; i >= 0 && i < cells.length; i += dir) if (focusCell(cells[i])) return true;
    return false;
  };
  if (e.key === "ArrowUp") { if (vert(-1)) e.preventDefault(); }
  else if (e.key === "ArrowDown" || e.key === "Enter") { if (vert(1)) e.preventDefault(); }
  else if (e.key === "ArrowLeft") { if (el.selectionStart === 0 && el.selectionEnd === 0 && horiz(-1)) e.preventDefault(); }
  else if (e.key === "ArrowRight") { const end = el.value.length; if (el.selectionStart === end && el.selectionEnd === end && horiz(1)) e.preventDefault(); }
}

function marksAddTask(subj) { _subjectMarks(_marksData, subj).tasks.push({ mark: "", weight: "" }); renderMarks(); }
function marksDelTask(subj) { const t = _subjectMarks(_marksData, subj).tasks; if (t.length > 1) t.pop(); renderMarks(); }
function marksAddPart(subj) { _subjectMarks(_marksData, subj).parts.push({ name: "", possible: "", got: "" }); renderMarks(); }
function marksDelPart(subj) { const p = _subjectMarks(_marksData, subj).parts; if (p.length) p.pop(); renderMarks(); }

async function importCsv(replace = false) {
  if (replace && !confirm("Replace ALL study sessions with the current CSV?\n\nThis deletes every existing timer/logged/imported session and loads the CSV fresh — use this when swapping in someone else's study log.")) return;
  const btnId = replace ? "replace-csv-btn" : "import-csv-btn";
  const btn = document.getElementById(btnId);
  const orig = btn.textContent;
  btn.textContent = replace ? "Replacing..." : "Importing...";
  document.getElementById("import-csv-btn").disabled = true;
  document.getElementById("replace-csv-btn").disabled = true;
  try {
    const res = await api("/api/sessions/import-csv" + (replace ? "?replace=true" : ""), "POST");
    if (res.error) { alert(`Error: ${res.error}`); return; }
    _selectedSubject = null;
    await Promise.all([loadTimerStats(), loadSessionHistory(), loadStudyCharts()]);
    showToast(replace ? `Replaced — loaded ${res.added} sessions from CSV` : `Imported ${res.added} sessions (${res.skipped} already existed)`);
  } catch (e) {
    alert(`Error: ${e.message}`);
  } finally {
    btn.textContent = orig;
    document.getElementById("import-csv-btn").disabled = false;
    document.getElementById("replace-csv-btn").disabled = false;
  }
}

function showToast(msg) {
  const t = document.createElement("div");
  t.className = "fixed bottom-6 right-6 bg-indigo-600 text-white px-5 py-3 rounded-xl shadow-lg text-sm font-medium z-50 transition";
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3000);
}

// ── Error Log ─────────────────────────────────────────────────────
let _errlogEntries = [];      // raw rows for the current subject, newest first
let _errlogSelectedText = null; // canonical error_text currently focused for the chart/detail
let _errlogSuggestions = [];  // current fuzzy-match candidates while typing
let _errlogActiveIdx = -1;    // index into _errlogSuggestions highlighted by arrow keys
let _errlogSubject = null;    // currently selected subject name
let _errlogTopicFilter = null; // subtopic currently filtering the list, or null for all

function renderErrorLogSubjectTabs() {
  const host = document.getElementById("errlog-subject-tabs");
  if (!host) return;
  if (!subjects.length) { host.innerHTML = `<span class="text-xs text-gray-500">No subjects — add some in the Dashboard.</span>`; return; }
  if (!_errlogSubject || !subjects.some(s => s.name === _errlogSubject)) _errlogSubject = subjects[0].name;
  host.innerHTML = subjects.map(s => {
    const active = s.name === _errlogSubject;
    return `<button class="errlog-subject-tab ${active ? "btn-primary" : "btn-secondary"} text-xs" data-subject="${_esc(s.name)}">${_esc(s.name)}</button>`;
  }).join("");
}

function selectErrorSubject(name) {
  if (name === _errlogSubject) return;
  _errlogSubject = name;
  _errlogSelectedText = null;
  _errlogTopicFilter = null;
  loadErrorLog();
}

// Topics available to filter by, for the current subject's entries — unique
// subtopics sorted by how often they show up so common ones sit up front.
function renderErrorTopicFilter() {
  const host = document.getElementById("errlog-topic-filter");
  if (!host) return;
  const topics = _errlogSubtopics().sort((a, b) => b.count - a.count);
  if (!topics.length) { host.innerHTML = ""; return; }
  if (_errlogTopicFilter && !topics.some(t => t.text === _errlogTopicFilter)) _errlogTopicFilter = null;
  const allActive = !_errlogTopicFilter;
  host.innerHTML = `<button class="errlog-topic-chip ${allActive ? "btn-primary" : "btn-secondary"} text-xs" data-topic="">All topics</button>`
    + topics.map(t => {
        const active = t.text === _errlogTopicFilter;
        return `<button class="errlog-topic-chip ${active ? "btn-primary" : "btn-secondary"} text-xs" data-topic="${_esc(t.text)}">${_esc(t.text)} (${t.count})</button>`;
      }).join("");
}

function selectErrorTopicFilter(topic) {
  _errlogTopicFilter = topic || null;
  _errlogSelectedText = null;
  renderErrorTopicFilter();
  renderErrorLogIdle();
}

// Rows for the current subject, narrowed to the active topic filter (if any).
function _errlogFilteredEntries() {
  if (!_errlogTopicFilter) return _errlogEntries;
  return _errlogEntries.filter(e =>
    (e.subtopic || "").split(",").map(t => t.trim()).includes(_errlogTopicFilter));
}

// Event delegation (safety net, matches the tracker-tab pattern above)
document.addEventListener("click", (e) => {
  const btn = e.target.closest(".errlog-subject-tab");
  if (btn && btn.dataset.subject) selectErrorSubject(btn.dataset.subject);
  const chip = e.target.closest(".errlog-topic-chip");
  if (chip) selectErrorTopicFilter(chip.dataset.topic);
});

async function loadErrorLog() {
  renderErrorLogSubjectTabs();
  _errlogEntries = _errlogSubject ? await api(`/api/errors?subject=${encodeURIComponent(_errlogSubject)}`) : [];
  renderErrorTopicFilter();
  renderErrorLogIdle();
  clearErrorSuggestions();
  clearSubtopicSuggestions();
}

// Character-bigram Dice coefficient — cheap fuzzy match that ranks partial,
// in-progress typing ("dropped a minu") close to its finished form well.
function _bigrams(s) {
  const t = s.toLowerCase().replace(/\s+/g, " ").trim();
  const out = [];
  for (let i = 0; i < t.length - 1; i++) out.push(t.slice(i, i + 2));
  return out;
}
function _diceSimilarity(a, b) {
  const ba = _bigrams(a), bb = _bigrams(b);
  if (!ba.length || !bb.length) return 0;
  const counts = new Map();
  ba.forEach(g => counts.set(g, (counts.get(g) || 0) + 1));
  let hits = 0;
  bb.forEach(g => {
    const c = counts.get(g) || 0;
    if (c > 0) { hits++; counts.set(g, c - 1); }
  });
  return (2 * hits) / (ba.length + bb.length);
}
function _errlogScore(query, candidate) {
  const q = query.toLowerCase().trim();
  const c = candidate.toLowerCase();
  if (!q) return 0;
  if (c.startsWith(q)) return 1 + (q.length / c.length); // prefix match ranks highest
  if (c.includes(q)) return 0.9 + (q.length / c.length) * 0.1;
  return _diceSimilarity(q, c);
}

// Group raw rows by exact error_text -> {text, count, lastAt, occurrences}
function _errlogGroups(entries) {
  const map = new Map();
  entries.forEach(e => {
    if (!map.has(e.error_text)) map.set(e.error_text, { text: e.error_text, count: 0, lastAt: e.created_at, occurrences: [] });
    const g = map.get(e.error_text);
    g.count++;
    g.occurrences.push(e);
    if (e.created_at > g.lastAt) g.lastAt = e.created_at;
  });
  return [...map.values()];
}

let _errlogCurrentGroups = []; // groups backing the currently-rendered list, indexed for click handlers

function renderErrorLogIdle() {
  document.getElementById("errlog-list-title").textContent = _errlogTopicFilter ? `Mistakes · ${_errlogTopicFilter}` : "All Mistakes";
  const groups = _errlogGroups(_errlogFilteredEntries()).sort((a, b) => b.count - a.count || (b.lastAt < a.lastAt ? -1 : 1));
  _errlogCurrentGroups = groups;
  const listEl = document.getElementById("errlog-list");
  if (!groups.length) {
    listEl.innerHTML = `<p class="text-sm" style="color:var(--ink-faint)">No mistakes logged for ${_errlogTopicFilter ? "this topic" : "this subject"} yet.</p>`;
  } else {
    if (!_errlogSelectedText || !groups.some(g => g.text === _errlogSelectedText)) _errlogSelectedText = groups[0].text;
    listEl.innerHTML = groups.map((g, i) => {
      const active = g.text === _errlogSelectedText;
      const last = new Date(g.lastAt).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
      const subs = g.occurrences.filter(o => o.subtopic).slice(0, 1).map(o => _esc(o.subtopic));
      return `<div class="errlog-row${active ? " active" : ""}" onclick="selectErrorGroup(${i})">
        <div class="errlog-row-top">
          <span class="errlog-row-text">${_esc(g.text)}</span>
          <span class="errlog-row-count">${g.count}×</span>
        </div>
        <div class="errlog-row-meta">Last: ${last}${subs.length ? ` · ${subs[0]}` : ""}</div>
      </div>`;
    }).join("");
  }
  renderErrorLogChart();
  renderErrorOccurrences();
}

function selectErrorGroup(idx) {
  const g = _errlogCurrentGroups[idx];
  if (!g) return;
  _errlogSelectedText = g.text;
  renderErrorLogIdle();
}

// ── Occurrences (individual rows) + edit/delete ──────────────────────
function renderErrorOccurrences() {
  const host = document.getElementById("errlog-occurrences");
  const titleEl = document.getElementById("errlog-occurrences-title");
  if (!host) return;
  const scoped = _errlogFilteredEntries();
  const rows = (_errlogSelectedText ? scoped.filter(e => e.error_text === _errlogSelectedText) : scoped)
    .slice()
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  titleEl.textContent = _errlogSelectedText
    ? `Occurrences · ${_errlogSelectedText.length > 50 ? _errlogSelectedText.slice(0, 50) + "…" : _errlogSelectedText}`
    : "Occurrences";
  if (!rows.length) { host.innerHTML = `<p class="text-sm" style="color:var(--ink-faint)">Nothing logged yet.</p>`; return; }
  host.innerHTML = rows.map(e => {
    const dt = new Date(e.created_at);
    const date = dt.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
    const time = dt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return `<div class="flex items-center gap-3 p-2" style="border:1px solid var(--line)">
      <span class="text-xs font-mono shrink-0" style="color:var(--ink-faint)">${date} ${time}</span>
      <span class="text-sm flex-1 min-w-0 truncate">${_esc(e.error_text)}</span>
      ${e.subtopic ? `<span class="text-xs shrink-0" style="color:var(--ink-faint)">${_esc(e.subtopic)}</span>` : ""}
      <button onclick="openEditError(${e.id})" class="text-gray-600 hover:text-indigo-400 transition text-base shrink-0" title="Edit">✎</button>
      <button onclick="quickDeleteError(${e.id})" class="text-gray-600 hover:text-red-500 transition text-base shrink-0" title="Delete">✕</button>
    </div>`;
  }).join("");
}

async function quickDeleteError(id) {
  if (!confirm("Delete this logged mistake?")) return;
  await api(`/api/errors/${id}`, "DELETE");
  await loadErrorLog();
}

function openEditError(id) {
  const e = _errlogEntries.find(x => x.id === id);
  if (!e) return;
  document.getElementById("edit-error-id").value = id;
  document.getElementById("edit-error-text").value = e.error_text;
  document.getElementById("edit-error-subtopic").value = e.subtopic || "";
  document.getElementById("edit-error-datetime").value = new Date(e.created_at).toISOString().slice(0, 16);
  document.getElementById("edit-error-modal").classList.remove("hidden");
}

function closeEditErrorModal() {
  document.getElementById("edit-error-modal").classList.add("hidden");
}

async function saveEditError() {
  const id = document.getElementById("edit-error-id").value;
  const error_text = document.getElementById("edit-error-text").value.trim();
  const subtopic = document.getElementById("edit-error-subtopic").value.split(",").map(s => s.trim()).filter(Boolean).join(", ");
  const dtVal = document.getElementById("edit-error-datetime").value;
  if (!error_text || !dtVal) { alert("Fill in the mistake text and a valid date/time."); return; }
  try {
    await api(`/api/errors/${id}`, "PUT", { error_text, subtopic, created_at: dtVal + ":00+00:00" });
    closeEditErrorModal();
    _errlogSelectedText = error_text;
    await loadErrorLog();
    showToast("Mistake updated");
  } catch (e) {
    alert(`Error: ${e.message}`);
  }
}

async function deleteEditError() {
  const id = document.getElementById("edit-error-id").value;
  if (!confirm("Delete this logged mistake?")) return;
  await api(`/api/errors/${id}`, "DELETE");
  closeEditErrorModal();
  await loadErrorLog();
}

function renderErrorLogChart() {
  document.getElementById("errlog-chart-title").textContent = _errlogSelectedText
    ? `Frequency: ${_errlogSelectedText.length > 40 ? _errlogSelectedText.slice(0, 40) + "…" : _errlogSelectedText}`
    : "Frequency Over Time";
  const host = document.getElementById("errlog-chart");
  const scoped = _errlogFilteredEntries();
  const rows = _errlogSelectedText ? scoped.filter(e => e.error_text === _errlogSelectedText) : scoped;
  if (!rows.length) { host.innerHTML = `<p class="text-sm" style="color:var(--ink-faint)">No data yet.</p>`; return; }
  // Bucket by ISO week (Mon-start) so a handful of logged mistakes still reads as a trend.
  const buckets = new Map();
  rows.forEach(e => {
    const d = new Date(e.created_at);
    const day = (d.getUTCDay() + 6) % 7;
    const monday = new Date(d); monday.setUTCDate(d.getUTCDate() - day); monday.setUTCHours(0, 0, 0, 0);
    const key = monday.toISOString().slice(0, 10);
    buckets.set(key, (buckets.get(key) || 0) + 1);
  });
  const keys = [...buckets.keys()].sort();
  const bars = keys.map(k => ({
    label: new Date(k).toLocaleDateString([], { month: "short", day: "numeric" }),
    value: buckets.get(k),
  }));
  host.innerHTML = barChartSVG({ bars, color: "#d77a7a", yLabel: "Times", yunit: "" });
}

// ── Composer: live fuzzy suggestions + arrow-key nav ────────────────
function clearErrorSuggestions() {
  _errlogSuggestions = [];
  _errlogActiveIdx = -1;
  const box = document.getElementById("errlog-suggestions");
  if (box) { box.classList.add("hidden"); box.innerHTML = ""; }
}

// Mistakes tagged with at least one subtopic that matches (by prefix) a
// segment currently in the topic field — so "projectile motion" won't pull
// up mistakes only ever logged under "calculus".
function _errlogEntriesForCurrentTopic() {
  const { done, query } = _subtopicSegments();
  const wanted = [...done, query].map(t => t.toLowerCase()).filter(Boolean);
  if (!wanted.length) return _errlogEntries;
  return _errlogEntries.filter(e => {
    const tags = (e.subtopic || "").split(",").map(t => t.trim().toLowerCase()).filter(Boolean);
    if (!tags.length) return false;
    return wanted.some(w => tags.some(t => t.startsWith(w) || w.startsWith(t)));
  });
}

function onErrorTextInput() {
  const val = document.getElementById("errlog-text").value.trim();
  if (!val) { clearErrorSuggestions(); return; }
  const groups = _errlogGroups(_errlogEntriesForCurrentTopic());
  _errlogSuggestions = groups
    .map(g => ({ ...g, score: _errlogScore(val, g.text) }))
    .filter(g => g.score > 0.15)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8);
  _errlogActiveIdx = -1;
  renderErrorSuggestions();
}

function renderErrorSuggestions() {
  const box = document.getElementById("errlog-suggestions");
  if (!_errlogSuggestions.length) { box.classList.add("hidden"); box.innerHTML = ""; return; }
  box.classList.remove("hidden");
  box.innerHTML = _errlogSuggestions.map((g, i) => `
    <div class="errlog-suggestion${i === _errlogActiveIdx ? " active" : ""}" onmousedown="event.preventDefault();chooseErrorSuggestion(${i})">
      <span>${_esc(g.text)}</span>
      <span class="errlog-suggestion-count">${g.count}× · last ${new Date(g.lastAt).toLocaleDateString([], { month: "short", day: "numeric" })}</span>
    </div>`).join("");
}

function chooseErrorSuggestion(i) {
  _errlogActiveIdx = i;
  submitErrorLog();
}

function onErrorTextKeydown(e) {
  if (!_errlogSuggestions.length) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submitErrorLog(); }
    return;
  }
  if (e.key === "ArrowDown") {
    e.preventDefault();
    _errlogActiveIdx = Math.min(_errlogActiveIdx + 1, _errlogSuggestions.length - 1);
    renderErrorSuggestions();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    _errlogActiveIdx = Math.max(_errlogActiveIdx - 1, -1);
    renderErrorSuggestions();
  } else if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    submitErrorLog();
  } else if (e.key === "Escape") {
    clearErrorSuggestions();
  }
}

// Unique previously-used subtopics for the current subject -> {text, count, lastAt}
// Entries may themselves store several comma-separated subtopics, so split those out.
function _errlogSubtopics() {
  const map = new Map();
  _errlogEntries.forEach(e => {
    (e.subtopic || "").split(",").map(t => t.trim()).filter(Boolean).forEach(t => {
      if (!map.has(t)) map.set(t, { text: t, count: 0, lastAt: e.created_at });
      const s = map.get(t);
      s.count++;
      if (e.created_at > s.lastAt) s.lastAt = e.created_at;
    });
  });
  return [...map.values()];
}

// Split the composer's subtopic field into finished segments + the one still being typed
// (i.e. after the last comma), so suggestions match only what's currently in progress.
function _subtopicSegments() {
  const raw = document.getElementById("errlog-subtopic").value;
  const parts = raw.split(",").map(s => s.trim());
  const query = parts[parts.length - 1];
  const done = parts.slice(0, -1).filter(Boolean);
  return { done, query };
}

let _errlogSubtopicSuggestions = [];
let _errlogSubtopicActiveIdx = -1;

function clearSubtopicSuggestions() {
  _errlogSubtopicSuggestions = [];
  _errlogSubtopicActiveIdx = -1;
  const box = document.getElementById("errlog-subtopic-suggestions");
  if (box) { box.classList.add("hidden"); box.innerHTML = ""; }
}

// Grey inline hint shown after whatever the user has typed, nudging them to
// Tab into the mistake box instead of hunting for it with the mouse.
function updateSubtopicGhostHint() {
  const el = document.getElementById("errlog-subtopic");
  const hint = document.getElementById("errlog-subtopic-hint");
  if (!el || !hint) return;
  if (document.activeElement !== el || !el.value) {
    hint.classList.add("hidden");
    hint.innerHTML = "";
    return;
  }
  hint.classList.remove("hidden");
  hint.innerHTML = `<span class="ghost-typed">${_esc(el.value)}</span><span class="ghost-suffix">  Press Tab to jump to the mistake box</span>`;
}

function onSubtopicInput() {
  updateSubtopicGhostHint();
  if (document.getElementById("errlog-text").value.trim()) onErrorTextInput();
  const { done, query } = _subtopicSegments();
  if (!query) { clearSubtopicSuggestions(); return; }
  const doneLower = done.map(d => d.toLowerCase());
  _errlogSubtopicSuggestions = _errlogSubtopics()
    .filter(s => !doneLower.includes(s.text.toLowerCase()))
    .map(s => ({ ...s, score: _errlogScore(query, s.text) }))
    .filter(s => s.score > 0.15)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8);
  _errlogSubtopicActiveIdx = -1;
  renderSubtopicSuggestions();
}

function renderSubtopicSuggestions() {
  const box = document.getElementById("errlog-subtopic-suggestions");
  if (!_errlogSubtopicSuggestions.length) { box.classList.add("hidden"); box.innerHTML = ""; return; }
  box.classList.remove("hidden");
  box.innerHTML = _errlogSubtopicSuggestions.map((s, i) => `
    <div class="errlog-suggestion${i === _errlogSubtopicActiveIdx ? " active" : ""}" onmousedown="event.preventDefault();chooseSubtopicSuggestion(${i})">
      <span>${_esc(s.text)}</span>
      <span class="errlog-suggestion-count">${s.count}×</span>
    </div>`).join("");
}

// Fills in the segment currently being typed with the chosen subtopic, then
// leaves a trailing ", " so the user can keep typing another one right away.
function chooseSubtopicSuggestion(i) {
  const s = _errlogSubtopicSuggestions[i];
  if (!s) return;
  const { done } = _subtopicSegments();
  const el = document.getElementById("errlog-subtopic");
  el.value = [...done, s.text].join(", ") + ", ";
  el.focus();
  el.setSelectionRange(el.value.length, el.value.length);
  clearSubtopicSuggestions();
  updateSubtopicGhostHint();
}

function onSubtopicKeydown(e) {
  if (!_errlogSubtopicSuggestions.length) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    _errlogSubtopicActiveIdx = Math.min(_errlogSubtopicActiveIdx + 1, _errlogSubtopicSuggestions.length - 1);
    renderSubtopicSuggestions();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    _errlogSubtopicActiveIdx = Math.max(_errlogSubtopicActiveIdx - 1, -1);
    renderSubtopicSuggestions();
  } else if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    if (_errlogSubtopicActiveIdx >= 0) chooseSubtopicSuggestion(_errlogSubtopicActiveIdx);
    else { clearSubtopicSuggestions(); document.getElementById("errlog-text").focus(); }
  } else if (e.key === "," ) {
    // Comma finalizes the current segment — close the dropdown, let the browser insert it.
    clearSubtopicSuggestions();
  } else if (e.key === "Escape") {
    clearSubtopicSuggestions();
  }
}

async function submitErrorLog() {
  if (!_errlogSubject) { alert("Pick a subject first."); return; }
  const textEl = document.getElementById("errlog-text");
  const subtopicEl = document.getElementById("errlog-subtopic");
  let errorText = textEl.value.trim();
  // Enter with a suggestion arrowed-to logs a new occurrence of that same
  // mistake (keeps phrasing consistent so frequency counts actually add up).
  if (_errlogActiveIdx >= 0 && _errlogSuggestions[_errlogActiveIdx]) {
    errorText = _errlogSuggestions[_errlogActiveIdx].text;
  }
  if (!errorText) return;
  const subtopic = subtopicEl.value.split(",").map(s => s.trim()).filter(Boolean).join(", ");
  await api("/api/errors", "POST", { subject: _errlogSubject, error_text: errorText, subtopic });
  textEl.value = "";
  subtopicEl.value = "";
  clearErrorSuggestions();
  clearSubtopicSuggestions();
  updateSubtopicGhostHint();
  _errlogSelectedText = errorText;
  await loadErrorLog();
  textEl.focus();
}

document.addEventListener("DOMContentLoaded", () => {
  const textEl = document.getElementById("errlog-text");
  if (textEl) {
    textEl.addEventListener("input", onErrorTextInput);
    textEl.addEventListener("keydown", onErrorTextKeydown);
  }
  const subtopicEl = document.getElementById("errlog-subtopic");
  if (subtopicEl) {
    subtopicEl.addEventListener("input", onSubtopicInput);
    subtopicEl.addEventListener("keydown", onSubtopicKeydown);
    subtopicEl.addEventListener("focus", updateSubtopicGhostHint);
    subtopicEl.addEventListener("blur", updateSubtopicGhostHint);
  }
});
