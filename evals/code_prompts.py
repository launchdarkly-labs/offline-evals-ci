"""Read a variation's prompt from the files that `ldcli sync` pushes to LaunchDarkly.

When a pull request edits a synced prompt, LaunchDarkly still has the prompt from
before the edit. `ldcli sync` pushes the repository's prompt after the merge, so
the evals read the prompt from the same files to test what will ship.

`ldcli sync` keeps one file for each synced variation in
`.launchdarkly/<project-key>/configs/<config-key>/`:

- `<variation>.prompt.md` holds the prompt itself, in role blocks such as
  `<system>...</system>`. `ldcli sync prompts add` writes this file.
- `<variation>.ref.yaml` points to a prompt elsewhere in the repository.
  `ldcli sync prompts link` writes this file.

This module reads prompt files and links to a Python string constant
(`select: constants[id="NAME"]`), the two forms this repository uses. For any
other link it exits with a message, rather than test a prompt it can't read.
"""

import ast
import os
import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
PROMPT_SUFFIX = ".prompt.md"
REF_SUFFIX = ".ref.yaml"
ROLES = ("system", "user", "assistant")
ROLE_BLOCK = re.compile(r"<(system|user|assistant)>(.*?)</\1>", re.DOTALL)
PYTHON_CONSTANT = re.compile(r'constants\[id="([A-Za-z_][A-Za-z0-9_]*)"\]')


def config_dir(config_key: str, root: Path = ROOT) -> Path | None:
    """Return the directory of the config's synced variations, or None."""
    project = os.environ.get("LD_PROJECT_KEY")
    candidates = (
        [root / ".launchdarkly" / project / "configs" / config_key]
        if project
        else sorted((root / ".launchdarkly").glob(f"*/configs/{config_key}"))
    )
    found = [c for c in candidates if c.is_dir()]
    if len(found) > 1:
        raise SystemExit(f"More than one project in .launchdarkly syncs {config_key}. Set LD_PROJECT_KEY.")
    return found[0] if found else None


def synced_variations(config_key: str, root: Path = ROOT) -> list[str]:
    """Return the keys of the config's variations that this repository syncs."""
    directory = config_dir(config_key, root)
    if directory is None:
        return []
    keys = {p.name.removesuffix(PROMPT_SUFFIX) for p in directory.glob(f"*{PROMPT_SUFFIX}")}
    keys |= {p.name.removesuffix(REF_SUFFIX) for p in directory.glob(f"*{REF_SUFFIX}")}
    return sorted(keys)


def prompt_override(config_key: str, variation: str, handler_mode: str, root: Path = ROOT) -> dict | None:
    """Return the variation's prompt from code as generation overrides, or None
    when this repository doesn't sync the variation.

    The result has `messages` for a completion-mode variation and
    `instructions` for an agent-mode one. Passed as `generation` with
    `ai_config`, it replaces only the prompt: the model, its parameters and
    the rest still come from the variation in LaunchDarkly.
    """
    directory = config_dir(config_key, root)
    if directory is None:
        return None
    prompt_file = directory / f"{variation}{PROMPT_SUFFIX}"
    ref_file = directory / f"{variation}{REF_SUFFIX}"
    if prompt_file.is_file():
        return _read_prompt_file(prompt_file)
    if ref_file.is_file():
        text = _read_reference(ref_file, root)
        if handler_mode == "agent":
            return {"instructions": text}
        # A completion variation linked to a string gets one system message.
        return {"messages": [{"role": "system", "content": text}]}
    return None


def _normalize(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n").strip()


def _read_prompt_file(path: Path) -> dict:
    text = path.read_text(encoding="utf-8-sig").replace("\r\n", "\n")
    match = re.match(r"\A\s*---\n(.*?)\n---\n?(.*)\Z", text, re.DOTALL)
    if not match:
        raise SystemExit(f"{path}: missing YAML front matter")
    front = yaml.safe_load(match[1]) or {}
    body = _normalize(match[2])
    if front.get("mode") == "agent":
        return {"instructions": body}
    return {"messages": _messages(body, path)}


def _messages(body: str, path: Path) -> list[dict]:
    """Parse role blocks the way ldcli does. A body without them is one system message."""
    if not body:
        return []
    if not any(f"<{role}>" in body for role in ROLES):
        return [{"role": "system", "content": body}]
    messages, cursor = [], 0
    for block in ROLE_BLOCK.finditer(body):
        if body[cursor : block.start()].strip():
            raise SystemExit(f"{path}: text outside a role block")
        role = block[1]
        content = _normalize(block[2])
        # ldcli escapes role tags and backslashes inside a block.
        content = (
            content.replace(f"<\\/{role}>", f"</{role}>").replace(f"<\\{role}>", f"<{role}>").replace("\\\\", "\\")
        )
        messages.append({"role": role, "content": content})
        cursor = block.end()
    if body[cursor:].strip():
        raise SystemExit(f"{path}: text outside a role block, or an unclosed role block")
    return messages


def _read_reference(path: Path, root: Path) -> str:
    ref = yaml.safe_load(path.read_text()) or {}
    source = root / str(ref.get("file", ""))
    fmt = ref.get("format") or ("python" if source.suffix == ".py" else None)
    match = PYTHON_CONSTANT.fullmatch(str(ref.get("select", "")))
    mapping = ref.get("map") or {"prompt": "$"}
    if fmt != "python" or not match or mapping != {"prompt": "$"}:
        raise SystemExit(
            f"{path.name}: the evals read links to a Python string constant "
            f'(format: python, select: constants[id="NAME"]). Extend evals/code_prompts.py '
            f"to read this link."
        )
    return _normalize(_python_constant(source, match[1]))


def _python_constant(source: Path, name: str) -> str:
    """Return the value of a module-level string constant, without running the file."""
    value = None
    for node in ast.parse(source.read_text(), filename=str(source)).body:
        targets = (
            node.targets if isinstance(node, ast.Assign) else [node.target] if isinstance(node, ast.AnnAssign) else []
        )
        if any(isinstance(t, ast.Name) and t.id == name for t in targets) and node.value is not None:
            value = node.value
    if value is None:
        raise SystemExit(f"{source}: no module-level constant {name}")
    try:
        text = ast.literal_eval(value)
    except ValueError:
        raise SystemExit(f"{source}: {name} is not a string literal") from None
    if not isinstance(text, str):
        raise SystemExit(f"{source}: {name} is not a string")
    return text
