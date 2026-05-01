// ── State ─────────────────────────────────────────────────────────
let subjects = [];
let allNotes = [];
let currentNoteId = null;
let currentPaperId = null;

const SUBJECT_COLORS = {
  "Math Ext 1": "#6366f1",
  "Math Ext 2": "#8b5cf6",
  "Physics": "#06b6d4",
  "Economics": "#10b981",
  "English Standard": "#f59e0b",
};

// ── Init ──────────────────────────────────────────────────────────
window.addEventListener("DOMContentLoaded", async () => {
  await loadConfig();
  checkOllama();
  showView("dashboard");
  pollSyncStatus();
});

async function loadConfig() {
  const res = await api("/api/config");
  subjects = res.subjects || [];
  populateSubjectSelects();
}

function populateSubjectSelects() {
  const selects = [
    "notes-subject-filter", "analysis-subject", "af-subject",
    "timer-subject", "log-subject", "history-subject-filter",
  ];
  selects.forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    subjects.forEach(s => {
      const opt = document.createElement("option");
      opt.value = s.name;
      opt.textContent = s.name;
      el.appendChild(opt);
    });
  });
}

// ── Navigation ────────────────────────────────────────────────────
function showView(name) {
  document.querySelectorAll(".view").forEach(v => v.classList.add("hidden"));
  document.querySelectorAll(".nav-btn").forEach(b => b.classList.remove("active"));
  document.getElementById(`view-${name}`)?.classList.remove("hidden");
  document.querySelector(`[data-view="${name}"]`)?.classList.add("active");

  const loaders = {
    dashboard: loadDashboard,
    notes: loadNotes,
    analysis: loadAnalysis,
    plan: loadPlan,
    assessments: loadAssessments,
    goals: loadGoals,
    timer: loadTimerView,
    trackers: () => loadTracker(window._currentTracker || "ext1"),
  };
  loaders[name]?.();
}

function loadTracker(name) {
  window._currentTracker = name;
  const frame = document.getElementById("tracker-frame");
  if (frame && frame.getAttribute("src") !== `/static/loggers/${name}.html`) {
    frame.src = `/static/loggers/${name}.html`;
  }
  document.querySelectorAll(".tracker-tab").forEach(b => {
    const active = b.dataset.tracker === name;
    b.classList.toggle("btn-primary", active);
    b.classList.toggle("btn-secondary", !active);
  });
}
window.loadTracker = loadTracker;

// Event delegation as a safety net (works even if inline onclick is stripped)
document.addEventListener("click", (e) => {
  const btn = e.target.closest(".tracker-tab");
  if (btn && btn.dataset.tracker) loadTracker(btn.dataset.tracker);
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
      <p class="font-semibold text-white mb-3">Sync complete</p>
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
  await Promise.all([loadDashPlan(), loadDashAssessments(), loadSubjectCards()]);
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
      .filter(a => new Date(a.date) >= new Date())
      .slice(0, 5);
    if (!upcoming.length) { el.textContent = "No upcoming assessments."; return; }
    el.innerHTML = upcoming.map(a => {
      const days = Math.ceil((new Date(a.date) - new Date()) / 86400000);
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
        const days = Math.ceil((new Date(h.due_date) - new Date()) / 86400000);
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
    const today = new Date();
    el.innerHTML = assessments.map(a => {
      const date = new Date(a.date);
      const days = Math.ceil((date - today) / 86400000);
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

async function loadTimerView() {
  await Promise.all([checkActiveSession(), loadTimerStats(), loadSessionHistory()]);
  // pre-fill log datetime to now
  const now = new Date();
  now.setMinutes(now.getMinutes() - now.getTimezoneOffset());
  document.getElementById("log-datetime").value = now.toISOString().slice(0, 16);
}

async function checkActiveSession() {
  try {
    const session = await api("/api/sessions/active");
    if (session) {
      _activeSessionId = session.id;
      _timerStart = new Date(session.started_at);
      const subj = session.subject;
      const topic = session.topic || "";
      document.getElementById("timer-active-label").textContent =
        `${subj}${topic ? " — " + topic : ""}`;
      setTimerRunning(true);
      startTickInterval();
    } else {
      setTimerRunning(false);
    }
  } catch {}
}

function setTimerRunning(running) {
  document.getElementById("timer-controls-idle").classList.toggle("hidden", running);
  document.getElementById("timer-controls-running").classList.toggle("hidden", !running);
  if (!running) {
    document.getElementById("timer-display").textContent = "00:00:00";
    document.getElementById("timer-active-label").textContent = "";
  }
}

function startTickInterval() {
  if (_timerInterval) clearInterval(_timerInterval);
  _timerInterval = setInterval(() => {
    if (!_timerStart) return;
    const elapsed = Math.floor((Date.now() - _timerStart.getTime()) / 1000);
    const h = Math.floor(elapsed / 3600);
    const m = Math.floor((elapsed % 3600) / 60);
    const s = elapsed % 60;
    document.getElementById("timer-display").textContent =
      `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`;
  }, 1000);
}

async function startTimer() {
  const subject = document.getElementById("timer-subject").value;
  const topic = document.getElementById("timer-topic").value.trim();
  if (!subject) { alert("Select a subject first."); return; }
  try {
    const res = await api("/api/sessions/start", "POST", { subject, topic });
    _activeSessionId = res.session_id;
    _timerStart = new Date(res.started_at);
    document.getElementById("timer-active-label").textContent =
      `${subject}${topic ? " — " + topic : ""}`;
    setTimerRunning(true);
    startTickInterval();
  } catch (e) {
    alert(`Error: ${e.message}`);
  }
}

async function stopTimer() {
  if (!_activeSessionId) return;
  clearInterval(_timerInterval);
  _timerInterval = null;
  try {
    const res = await api("/api/sessions/stop", "POST", { session_id: _activeSessionId });
    const mins = res.duration_mins;
    const h = Math.floor(mins / 60);
    const m = Math.floor(mins % 60);
    _activeSessionId = null;
    _timerStart = null;
    setTimerRunning(false);
    await Promise.all([loadTimerStats(), loadSessionHistory()]);
    const msg = h > 0 ? `${h}h ${m}min saved!` : `${Math.round(mins)}min saved!`;
    showToast(msg);
  } catch (e) {
    alert(`Error: ${e.message}`);
  }
}

async function cancelTimer() {
  if (!_activeSessionId) return;
  if (!confirm("Discard this timer session?")) return;
  clearInterval(_timerInterval);
  _timerInterval = null;
  try {
    await api(`/api/sessions/${_activeSessionId}`, "DELETE");
  } catch {}
  _activeSessionId = null;
  _timerStart = null;
  setTimerRunning(false);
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
      started_at: datetime ? new Date(datetime).toISOString() : "",
      notes,
    });
    document.getElementById("log-duration").value = "";
    document.getElementById("log-topic").value = "";
    document.getElementById("log-notes").value = "";
    await Promise.all([loadTimerStats(), loadSessionHistory()]);
    showToast("Session logged!");
  } catch (e) {
    alert(`Error: ${e.message}`);
  }
}

async function loadTimerStats() {
  const el = document.getElementById("timer-stats");
  try {
    const stats = await api("/api/sessions/stats");
    if (!stats.length) {
      el.innerHTML = `<p class="text-gray-500 text-sm col-span-5">No sessions yet.</p>`;
      return;
    }
    el.innerHTML = stats.map(s => {
      const color = SUBJECT_COLORS[s.subject] || "#6366f1";
      const hrs = (s.total_mins / 60).toFixed(1);
      return `<div class="card text-center">
        <div class="w-2 h-2 rounded-full mx-auto mb-2" style="background:${color}"></div>
        <p class="text-xs text-gray-400 truncate">${s.subject}</p>
        <p class="text-xl font-bold mt-1">${hrs}h</p>
        <p class="text-xs text-gray-500">${s.session_count} sessions</p>
      </div>`;
    }).join("");
  } catch {}
}

async function loadSessionHistory() {
  const el = document.getElementById("session-history");
  const subject = document.getElementById("history-subject-filter")?.value || "";
  try {
    const url = subject ? `/api/sessions?subject=${encodeURIComponent(subject)}` : "/api/sessions";
    const sessions = await api(url);
    if (!sessions.length) {
      el.innerHTML = `<p class="text-gray-500 text-sm">No sessions logged yet.</p>`;
      return;
    }
    el.innerHTML = sessions.map(s => {
      const color = SUBJECT_COLORS[s.subject] || "#6366f1";
      const mins = s.duration_mins || 0;
      const h = Math.floor(mins / 60);
      const m = Math.round(mins % 60);
      const duration = h > 0 ? `${h}h ${m}m` : `${m}m`;
      const date = s.started_at ? new Date(s.started_at).toLocaleString([], {
        month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"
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
        <button onclick="deleteSession(${s.id})" class="text-gray-600 hover:text-red-400 transition text-lg shrink-0">✕</button>
      </div>`;
    }).join("");
  } catch {}
}

async function deleteSession(id) {
  if (!confirm("Delete this session?")) return;
  await api(`/api/sessions/${id}`, "DELETE");
  await Promise.all([loadTimerStats(), loadSessionHistory()]);
}

async function importCsv() {
  const btn = document.getElementById("import-csv-btn");
  btn.textContent = "Importing...";
  btn.disabled = true;
  try {
    const res = await api("/api/sessions/import-csv", "POST");
    if (res.error) { alert(`Error: ${res.error}`); return; }
    await Promise.all([loadTimerStats(), loadSessionHistory()]);
    showToast(`Imported ${res.added} sessions (${res.skipped} already existed)`);
  } catch (e) {
    alert(`Error: ${e.message}`);
  } finally {
    btn.textContent = "Import CSV History";
    btn.disabled = false;
  }
}

function showToast(msg) {
  const t = document.createElement("div");
  t.className = "fixed bottom-6 right-6 bg-indigo-600 text-white px-5 py-3 rounded-xl shadow-lg text-sm font-medium z-50 transition";
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 3000);
}
