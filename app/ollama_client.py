import re
import io
import base64
import httpx
import yaml
from pathlib import Path
from PIL import Image

_cfg = yaml.safe_load(Path("config.yaml").read_text())["ollama"]
BASE_URL = _cfg["base_url"]
EXTRACT_MODEL = _cfg["extraction_model"]
REASON_MODEL = _cfg["reasoning_model"]
TIMEOUT = _cfg.get("timeout", 180)

TILE_SIZE = 512   # pixels per tile side
TILE_OVERLAP = 32 # pixel overlap so symbols on borders aren't split

_B64_RE = re.compile(r'src="data:image/(?:png|jpeg|jpg|gif|webp);base64,([^"]+)"')


def _strip_think(text: str) -> str:
    return re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL).strip()


def extract_images_from_html(html: str) -> list[str]:
    return _B64_RE.findall(html)


def tile_image(b64: str) -> list[str]:
    """
    Decode a base64 image, slice it into TILE_SIZE×TILE_SIZE squares with
    a small overlap, and return each tile as a raw base64 string.
    """
    img_bytes = base64.b64decode(b64)
    img = Image.open(io.BytesIO(img_bytes)).convert("RGB")
    w, h = img.size

    # If the image is already small enough, return as-is
    if w <= TILE_SIZE and h <= TILE_SIZE:
        return [b64]

    tiles = []
    step = TILE_SIZE - TILE_OVERLAP
    y = 0
    while y < h:
        x = 0
        while x < w:
            box = (x, y, min(x + TILE_SIZE, w), min(y + TILE_SIZE, h))
            tile = img.crop(box)
            buf = io.BytesIO()
            tile.save(buf, format="PNG")
            tiles.append(base64.b64encode(buf.getvalue()).decode("utf-8"))
            x += step
        y += step

    return tiles


async def _generate(model: str, prompt: str) -> str:
    async with httpx.AsyncClient(timeout=TIMEOUT) as client:
        r = await client.post(
            f"{BASE_URL}/api/generate",
            json={"model": model, "prompt": prompt, "stream": False},
        )
        r.raise_for_status()
        raw = r.json().get("response", "")
        return _strip_think(raw)


async def _generate_with_images(model: str, prompt: str, images: list[str]) -> str:
    """Send prompt + images to a vision model."""
    async with httpx.AsyncClient(timeout=TIMEOUT) as client:
        r = await client.post(
            f"{BASE_URL}/api/generate",
            json={"model": model, "prompt": prompt, "images": images, "stream": False},
        )
        r.raise_for_status()
        raw = r.json().get("response", "")
        return _strip_think(raw)


async def check_ollama() -> dict:
    try:
        async with httpx.AsyncClient(timeout=5) as client:
            r = await client.get(f"{BASE_URL}/api/tags")
            models = [m["name"] for m in r.json().get("models", [])]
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
    return await _generate(EXTRACT_MODEL, prompt)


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
    return await _generate(EXTRACT_MODEL, prompt)


async def _ocr_tiles(images: list[str], prompt_prefix: str) -> list[str]:
    """
    For each full image, tile it into TILE_SIZE squares, send each tile to
    the extraction model one at a time, collect all responses.
    """
    results = []
    for page_idx, img_b64 in enumerate(images):
        try:
            tiles = tile_image(img_b64)
        except Exception:
            tiles = [img_b64]

        for tile_idx, tile_b64 in enumerate(tiles):
            prompt = (
                f"{prompt_prefix}\n"
                f"(Page {page_idx + 1}, tile {tile_idx + 1} of {len(tiles)})"
            )
            try:
                result = await _generate_with_images(EXTRACT_MODEL, prompt, [tile_b64])
                if result.strip():
                    results.append(result.strip())
            except Exception:
                continue

    return results


async def summarize_note(plain_text: str, title: str, raw_html: str = "") -> str:
    _summary_prompt = (
        "You are reading a tile of a handwritten HSC student note. "
        "Extract all visible text and mathematical notation exactly as written. "
        "Pay close attention to integral signs (∫), fractions, superscripts, subscripts, "
        "Greek letters, and any other mathematical symbols. "
        "Output the raw content of this tile only — no commentary."
    )
    _final_prompt = (
        "Summarise the following HSC student note content in exactly 8–12 bullet points.\n"
        "Each bullet covers one key concept, formula, or fact. "
        "Start each line with '• '. Plain text only, no LaTeX markup."
    )

    if len(plain_text.strip()) > 100:
        prompt = f"{_final_prompt}\n\nTitle: {title}\nContent:\n{plain_text[:6000]}"
        return await _generate(REASON_MODEL, prompt)

    images = extract_images_from_html(raw_html) if raw_html else []
    if not images:
        return f"• {title} (no content could be extracted)"

    # OCR all tiles, then summarise the combined text
    tile_texts = await _ocr_tiles(images[:3], _summary_prompt)
    if not tile_texts:
        return f"• {title} (images could not be processed)"

    combined = "\n".join(tile_texts)
    prompt = f"{_final_prompt}\n\nTitle: {title}\nExtracted content:\n{combined[:6000]}"
    return await _generate(REASON_MODEL, prompt)


async def classify_note(plain_text: str, title: str, raw_html: str = "") -> str:
    classify_prompt = (
        "Classify this HSC student note.\n"
        "A 'practice_paper' has exam-style questions with answers, worked solutions, or blank questions.\n"
        "A 'class_note' has theory, definitions, diagrams, formulas, or lecture content.\n"
        "Respond with EXACTLY one word: practice_paper or class_note"
    )

    # If we have enough plain text, use the fast text-only path
    if len(plain_text.strip()) > 100:
        prompt = f"{classify_prompt}\n\nTitle: {title}\nContent:\n{plain_text[:2000]}"
        result = await _generate(REASON_MODEL, prompt)
        return "practice_paper" if "practice_paper" in result.lower() else "class_note"

    # Note is image-only — extract images from HTML and use vision model
    images = extract_images_from_html(raw_html) if raw_html else []
    if not images:
        # Nothing to go on except the title
        prompt = f"{classify_prompt}\n\nTitle only (no content available): {title}"
        result = await _generate(REASON_MODEL, prompt)
        return "practice_paper" if "practice_paper" in result.lower() else "class_note"

    # OCR all tiles, then classify the combined extracted text
    _ocr_prompt = (
        "You are reading a tile of a handwritten HSC student note. "
        "Extract all visible text exactly as written. "
        "Note whether you see exam-style questions, worked solutions, or answer spaces."
    )
    tile_texts = await _ocr_tiles(images[:4], _ocr_prompt)
    if not tile_texts:
        return "class_note"

    combined = "\n".join(tile_texts)
    prompt = f"{classify_prompt}\n\nTitle: {title}\nExtracted content:\n{combined[:4000]}"
    result = await _generate(REASON_MODEL, prompt)
    return "practice_paper" if "practice_paper" in result.lower() else "class_note"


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
    raw = await _generate(REASON_MODEL, prompt)
    json_match = re.search(r"\{.*\}", raw, re.DOTALL)
    if json_match:
        import json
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
    raw = await _generate(REASON_MODEL, prompt)
    json_match = re.search(r"\{.*\}", raw, re.DOTALL)
    if json_match:
        import json
        try:
            return json.loads(json_match.group())
        except Exception:
            pass
    return {"error": raw[:300]}


async def generate_study_plan(context: str) -> dict:
    prompt = f"""You are an HSC study coach. Generate a prioritised weekly study plan.

Context:
{context}

Create a 7-day study plan that:
- Prioritises subjects with upcoming assessments
- Addresses weak topics first within each subject
- Balances all subjects across the week
- Includes specific topics/activities for each session (30-90 min sessions)

Return ONLY valid JSON:
{{
  "week_summary": "one sentence overview",
  "days": [
    {{
      "day": "Monday",
      "sessions": [
        {{
          "subject": "Physics",
          "topic": "Kinematics",
          "duration_mins": 60,
          "activity": "Practice projectile motion problems",
          "reason": "Exam in 5 days, 45% score on last paper"
        }}
      ]
    }}
  ],
  "urgent_flags": ["any urgent warnings"]
}}"""
    raw = await _generate(REASON_MODEL, prompt)
    json_match = re.search(r"\{.*\}", raw, re.DOTALL)
    if json_match:
        import json
        try:
            return json.loads(json_match.group())
        except Exception:
            pass
    return {"error": raw[:300]}
