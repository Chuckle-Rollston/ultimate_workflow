import re
import io
import json
import base64
import httpx
import yaml
from pathlib import Path
from PIL import Image
from typing import Callable, Optional

_cfg = yaml.safe_load(Path("config.yaml").read_text())["lmstudio"]
BASE_URL = _cfg["base_url"]
MODEL = _cfg["model"]
VISION_MODEL = _cfg.get("vision_model", "")
TIMEOUT = _cfg.get("timeout", 300)
VISION_TIMEOUT = _cfg.get("vision_timeout", 600)

# Kept for call sites that reference these names
EXTRACT_MODEL = MODEL
CLASSIFY_MODEL = MODEL
REASON_MODEL = MODEL

_B64_RE = re.compile(r'src="data:image/(?:png|jpeg|jpg|gif|webp);base64,([^"]+)"')


def _strip_think(text: str) -> str:
    return re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL).strip()


def extract_images_from_html(html: str) -> list[str]:
    return _B64_RE.findall(html)


def shrink_image(b64: str, max_side: int = 768) -> str:
    """Resize to max_side and encode as JPEG q=85 to minimise vision payload."""
    try:
        img_bytes = base64.b64decode(b64)
        img = Image.open(io.BytesIO(img_bytes)).convert("RGB")
        w, h = img.size
        if max(w, h) > max_side:
            if w >= h:
                new_w, new_h = max_side, max(1, int(h * max_side / w))
            else:
                new_h, new_w = max_side, max(1, int(w * max_side / h))
            img = img.resize((new_w, new_h), Image.LANCZOS)
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=85)
        return base64.b64encode(buf.getvalue()).decode("utf-8")
    except Exception:
        return b64


def tile_image(b64: str, tile_size: int = 512, overlap: int = 32) -> list[str]:
    img_bytes = base64.b64decode(b64)
    img = Image.open(io.BytesIO(img_bytes)).convert("RGB")
    w, h = img.size
    if w <= tile_size and h <= tile_size:
        return [b64]
    tiles = []
    step = tile_size - overlap
    y = 0
    while y < h:
        x = 0
        while x < w:
            box = (x, y, min(x + tile_size, w), min(y + tile_size, h))
            tile = img.crop(box)
            buf = io.BytesIO()
            tile.save(buf, format="PNG")
            tiles.append(base64.b64encode(buf.getvalue()).decode("utf-8"))
            x += step
        y += step
    return tiles


# ── LM Studio OpenAI-compatible API ───────────────────────────────────────────

_SYSTEM = {
    "role": "system",
    "content": (
        "You are a helpful assistant. Each request is completely independent — "
        "ignore any previous conversation history and focus only on the current message."
    ),
}


def _chat_payload(model: str, prompt: str, images: Optional[list[str]] = None,
                  stream: bool = False) -> dict:
    """Build a /v1/chat/completions request body with a fresh context each call."""
    if images and VISION_MODEL:
        content = [{"type": "text", "text": prompt}]
        for b64 in images:
            content.append({
                "type": "image_url",
                "image_url": {"url": f"data:image/jpeg;base64,{b64}"}
            })
        messages = [_SYSTEM, {"role": "user", "content": content}]
    else:
        messages = [_SYSTEM, {"role": "user", "content": prompt}]
    return {"model": model, "messages": messages, "stream": stream}


async def _generate_stream(
    model: str,
    prompt: str,
    images: Optional[list[str]] = None,
    on_chunk: Optional[Callable[[str], None]] = None,
) -> str:
    """Stream /v1/chat/completions, returning full response with <think> stripped."""
    payload = _chat_payload(model, prompt, images, stream=True)
    full = ""
    async with httpx.AsyncClient(timeout=TIMEOUT) as client:
        async with client.stream(
            "POST", f"{BASE_URL}/v1/chat/completions", json=payload
        ) as r:
            r.raise_for_status()
            async for line in r.aiter_lines():
                line = line.strip()
                if not line or line == "data: [DONE]":
                    continue
                if line.startswith("data: "):
                    line = line[6:]
                try:
                    chunk = json.loads(line)
                except json.JSONDecodeError:
                    continue
                token = (
                    chunk.get("choices", [{}])[0]
                    .get("delta", {})
                    .get("content", "")
                ) or ""
                if token:
                    full += token
                    if on_chunk:
                        try:
                            on_chunk(full)
                        except Exception:
                            pass
    return _strip_think(full)


async def _generate(model: str, prompt: str, on_chunk=None) -> str:
    return await _generate_stream(model, prompt, on_chunk=on_chunk)


async def _generate_with_images(
    model: str, prompt: str, images: list[str], on_chunk=None
) -> str:
    """Vision call — only works if vision_model is configured in config.yaml."""
    if not VISION_MODEL:
        raise RuntimeError(
            "No vision_model set in config.yaml lmstudio section. "
            "Load a vision-capable model in LM Studio and set vision_model."
        )
    payload = _chat_payload(VISION_MODEL, prompt, images, stream=False)
    async with httpx.AsyncClient(timeout=VISION_TIMEOUT) as client:
        r = await client.post(f"{BASE_URL}/v1/chat/completions", json=payload)
        r.raise_for_status()
        raw = (
            r.json().get("choices", [{}])[0]
            .get("message", {})
            .get("content", "")
        )
    result = _strip_think(raw)
    if on_chunk and result:
        on_chunk(result)
    return result


async def check_ollama() -> dict:
    """Check LM Studio status via /v1/models."""
    try:
        async with httpx.AsyncClient(timeout=5) as client:
            r = await client.get(f"{BASE_URL}/v1/models")
            models = [m["id"] for m in r.json().get("data", [])]
            return {"online": True, "models": models}
    except Exception:
        return {"online": False, "models": []}


async def extract_and_clean(html_content: str, title: str) -> str:
    prompt = f"""You are extracting the text content from an Apple Notes HTML export.
Title: {title}

HTML Content:
{html_content[:8000]}

Extract ALL the text content cleanly. Preserve structure (headings, lists, equations).
Remove only HTML tags. Keep all mathematical notation, formulas, and content intact.
Return only the extracted plain text, nothing else."""
    return await _generate(MODEL, prompt)


async def convert_to_latex(plain_text: str, title: str, subject: str) -> str:
    prompt = f"""Convert the following {subject} class note to clean LaTeX format.

Title: {title}
Content:
{plain_text[:6000]}

Rules:
- Use standard LaTeX document structure (no \\documentclass, just the body content)
- Use \\section{{}} for major headings, \\subsection{{}} for sub-headings
- Wrap all math in $...$ (inline) or \\[...\\] (display)
- Use \\begin{{itemize}} for lists
- Keep all content - do not summarise or omit anything
- Return only the LaTeX body content, no preamble"""
    return await _generate(MODEL, prompt)


async def summarize_note(plain_text: str, title: str, raw_html: str = "", on_chunk=None) -> str:
    _final_prompt = (
        "Summarise the following HSC student note content in exactly 8–12 bullet points.\n"
        "Each bullet covers one key concept, formula, or fact. "
        "Start each line with '• '. Plain text only, no LaTeX markup."
    )

    if len(plain_text.strip()) > 100:
        prompt = f"{_final_prompt}\n\nTitle: {title}\nContent:\n{plain_text[:6000]}"
        return await _generate(MODEL, prompt, on_chunk=on_chunk)

    images = extract_images_from_html(raw_html) if raw_html else []
    if not images:
        return f"• {title} (no content could be extracted)"

    if not VISION_MODEL:
        return f"• {title} (image-only note — load a vision model in LM Studio to summarise)"

    _vision_prompt = (
        "You are reading a page of a handwritten HSC student note.\n"
        "Read all handwritten content carefully, including maths notation "
        "(integrals ∫, fractions, Greek letters, superscripts).\n"
        "Summarise this page in 4–6 short bullets. Start each with '• '. Plain text only."
    )

    page_summaries = []
    errors = []
    for idx, img in enumerate(images[:3]):
        page_prompt = f"{_vision_prompt}\n\n(Page {idx + 1} of {min(len(images), 3)})"
        small = shrink_image(img)
        def _wrap(text, i=idx):
            if on_chunk:
                on_chunk(f"[Page {i + 1}]\n{text}")
        try:
            result = await _generate_with_images(MODEL, page_prompt, [small], on_chunk=_wrap)
            if result.strip():
                page_summaries.append(result.strip())
            else:
                errors.append(f"page {idx + 1}: empty response")
        except Exception as e:
            errors.append(f"page {idx + 1}: {type(e).__name__}: {str(e)[:100]}")

    if not page_summaries:
        return f"• {title} (vision failed — {'; '.join(errors)})"
    return "\n".join(page_summaries)


async def classify_note(plain_text: str, title: str, raw_html: str = "", on_chunk=None) -> str:
    classify_prompt = (
        "Classify this HSC student note.\n"
        "A 'practice_paper' has exam-style questions with answers, worked solutions, or blank questions.\n"
        "A 'class_note' has theory, definitions, diagrams, formulas, or lecture content.\n"
        "Respond with EXACTLY one word: practice_paper or class_note"
    )

    if len(plain_text.strip()) > 100:
        prompt = f"{classify_prompt}\n\nTitle: {title}\nContent:\n{plain_text[:2000]}"
        result = await _generate(MODEL, prompt, on_chunk=on_chunk)
        return "practice_paper" if "practice_paper" in result.lower() else "class_note"

    images = extract_images_from_html(raw_html) if raw_html else []

    if not images or not VISION_MODEL:
        # Text-only fallback using just the title
        prompt = f"{classify_prompt}\n\nTitle only (image-only note): {title}"
        result = await _generate(MODEL, prompt, on_chunk=on_chunk)
        return "practice_paper" if "practice_paper" in result.lower() else "class_note"

    vision_prompt = (
        f"You are looking at a page from an HSC student note titled '{title}'.\n"
        f"{classify_prompt}"
    )
    votes = []
    for idx, img in enumerate(images[:3]):
        small = shrink_image(img)
        def _wrap(text, i=idx):
            if on_chunk:
                on_chunk(f"[Page {i + 1}]\n{text}")
        try:
            result = await _generate_with_images(MODEL, vision_prompt, [small], on_chunk=_wrap)
            votes.append("practice_paper" if "practice_paper" in result.lower() else "class_note")
        except Exception:
            continue

    if not votes:
        return "class_note"
    return "practice_paper" if votes.count("practice_paper") > votes.count("class_note") else "class_note"


async def mark_paper(plain_text: str, subject: str, title: str) -> dict:
    prompt = f"""You are marking a {subject} practice paper written by an HSC student.

Paper: {title}
Content:
{plain_text[:8000]}

Task:
1. Extract each question and the student's answer
2. Determine the correct answer for each question
3. Assign marks (use the marks shown in the paper, or estimate 1 mark per question)
4. Identify which topic/concept each question tests
5. Give brief feedback for wrong/partial answers

Return ONLY valid JSON in this exact format:
{{
  "questions": [
    {{
      "number": "1a",
      "question": "question text",
      "student_answer": "what student wrote",
      "correct_answer": "correct answer",
      "marks_available": 2,
      "marks_obtained": 1,
      "topic": "topic name",
      "feedback": "brief feedback"
    }}
  ],
  "total_marks": 20,
  "obtained_marks": 15,
  "topics_covered": ["topic1", "topic2"],
  "overall_summary": "brief summary of performance"
}}"""
    raw = await _generate(MODEL, prompt)
    json_match = re.search(r"\{.*\}", raw, re.DOTALL)
    if json_match:
        try:
            return json.loads(json_match.group())
        except Exception:
            pass
    return {"error": "Could not parse marking response", "raw": raw[:500]}


async def analyze_weaknesses(papers_summary: str, subject: str) -> dict:
    prompt = f"""Analyze this {subject} student's performance data to identify weaknesses.

Performance Data:
{papers_summary}

Identify:
1. Topics with consistently low scores (< 60%)
2. Topics showing improvement or decline
3. The 3 most important topics to focus on right now

Return ONLY valid JSON:
{{
  "weak_topics": [
    {{"topic": "name", "average_score": 45, "attempts": 3, "trend": "declining"}}
  ],
  "strong_topics": [
    {{"topic": "name", "average_score": 85, "attempts": 2, "trend": "stable"}}
  ],
  "priority_focus": ["topic1", "topic2", "topic3"],
  "insight": "one sentence insight about overall performance"
}}"""
    raw = await _generate(MODEL, prompt)
    json_match = re.search(r"\{.*\}", raw, re.DOTALL)
    if json_match:
        try:
            return json.loads(json_match.group())
        except Exception:
            pass
    return {"error": raw[:300]}


async def generate_study_plan(
    skeleton_days: list[dict],
    subject_notes: list[str],
    hw_notes: list[str],
) -> dict:
    """
    Python builds the schedule (subjects + minutes). This function only asks the
    AI to fill in topic and activity text for each pre-built slot.
    """
    # Serialise the skeleton so the AI can see what slots to fill
    slots_text = []
    for day in skeleton_days:
        for s in day["sessions"]:
            slots_text.append(f'  {day["day"]} | {s["subject"]} | {s["duration_mins"]}min')
    slots_str = "\n".join(slots_text)

    subject_str = "\n".join(f"  - {n}" for n in subject_notes)
    hw_str = "\n".join(f"  - {n}" for n in hw_notes) if hw_notes else "  None"

    prompt = f"""You are an HSC study coach. Fill in the topic and activity for each study slot below.

Subject context (assessment, gaps, topics, weak areas):
{subject_str}

Outstanding homework:
{hw_str}

Slots to fill (Day | Subject | Duration):
{slots_str}

For EACH slot return a JSON object with exactly these fields:
  "day", "subject", "topic", "activity", "reason"

Return a JSON array of these objects — one per slot. No other text.
Example:
[
  {{"day":"Monday","subject":"Physics","topic":"Projectile Motion","activity":"Work through 5 past HSC projectile questions","reason":"Exam in 3 days, weakest topic"}},
  ...
]"""

    raw = await _generate(MODEL, prompt)
    arr_match = re.search(r"\[.*\]", raw, re.DOTALL)
    if not arr_match:
        # Fallback: return skeleton with empty activities
        return {"week_summary": "Study plan", "days": skeleton_days, "urgent_flags": []}

    try:
        filled = json.loads(arr_match.group())
    except Exception:
        return {"week_summary": "Study plan", "days": skeleton_days, "urgent_flags": []}

    # Merge AI-filled topic/activity back into the skeleton
    fill_map: dict[tuple, dict] = {}
    for item in filled:
        key = (item.get("day", ""), item.get("subject", ""))
        fill_map[key] = item

    for day in skeleton_days:
        for s in day["sessions"]:
            key = (day["day"], s["subject"])
            if key in fill_map:
                s["topic"] = fill_map[key].get("topic", "")
                s["activity"] = fill_map[key].get("activity", "")
                s["reason"] = fill_map[key].get("reason", "")

    # Build week summary from subject notes
    summary = "Prioritised plan: " + "; ".join(
        n.split(":")[0] for n in subject_notes[:3]
    )

    return {
        "week_summary": summary,
        "days": skeleton_days,
        "urgent_flags": [],
    }
