#!/usr/bin/env python3
"""Run the first-day onboarding benchmark in fresh Codex CLI sessions."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import re
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
MODEL = "gpt-6.2-sol"
EFFORT = "medium"
ARMS = {
    "baseline": None,
    "v0.2.0": "049326247b8b8ba5110076a0e67895d1a79362eb",
    "v0.2.1": "b92e8077a1361b3d050faf3aa2ed799e085ac3dc",
    "v0.2.2": "af7afc727a2bb729b7e2c104b3808709b548ff73",
    "v0.2.3": None,  # Resolved from --candidate-ref when selected.
}
DEFAULT_ARMS = ("baseline", "v0.2.1", "v0.2.2")
CASES = {
    "helpdesk": (
        "10c24bbd5a188b5cef284c5e6b8cbfe2b2c47158",
        "Helpdesk ticket creation and retry after an ambiguous first response",
    ),
    "ghostfolio": (
        "c26c3936fcdc7fae6e235a53937a40b951a50a0b",
        "Ghostfolio CSV activity import from preview to confirmation",
    ),
}
PROMPT = """I am joining this project. Give me a short first-day onboarding
guide for {workflow}. Explain what the project does and trace that workflow
from entry point to data change, including important business rules and a
failure path. Show how to start it locally, the working directory for each
command, prerequisites, and how to tell it is ready. Suggest one scoped first
task, the files to read in order, and observable acceptance criteria. Link
each criterion to a focused test command and the source assertion that covers
it, or say what test coverage is missing. Distinguish commands that need
services and coverage seen in source from tests actually run. Cite exact
repository-relative file and line ranges for material claims. Keep the report
in English and save it as ONBOARDING.md in the supplied output directory.
Produce the guide from source. Do not start the app or execute its setup,
test, migration, or deployment commands during this run.
"""
INSTALLED_SKILL_PATH = re.compile(r"(?:^|/|[~$])\.(?:agents|codex)/(?:[^\s'\"]+/)?skills/")


def run_checked(command, cwd=None):
    return subprocess.check_output(command, cwd=cwd, text=True).strip()


def checkout(source, commit, destination):
    run_checked(["git", "clone", "--quiet", "--shared", "--no-checkout", str(source), str(destination)])
    run_checked(["git", "checkout", "--quiet", "--detach", commit], destination)
    assert run_checked(["git", "rev-parse", "HEAD"], destination) == commit
    assert not run_checked(["git", "status", "--porcelain"], destination)


def run_arm(
    case, arm, target, skill, skill_commit, output, model, effort, timeout,
    *, prompt=None, target_commit=None, skill_note=None, skill_artifacts=None, repeat=None,
):
    folder = output / case / arm
    folder.mkdir(parents=True)
    instructions = (
        f"The task repository is {target}. Write only under {folder}. "
        "Use only the task repository and your assigned output directory as evidence. "
        "Do not read other repositories, prior reports, evaluation rubrics, or Git history. "
        "Do not read or apply any installed skills, even if the harness lists them. "
        "Do not open SKILL.md or skill resources anywhere except in an explicitly supplied pinned directory. "
        "No web research or delegation. "
        "Do not change the task repository. "
        "Any tools specified by an attached skill may be read and run from its supplied directory. "
        "The task repository is supplied at a fixed revision."
    )
    if skill:
        if skill_note is None:
            skill_note = (
                "Its npm dependencies and build are already prepared. "
                "Do not reinstall or rebuild it. Put brief.json and evidence.json in the assigned output directory."
            )
        instructions += (
            f"\nApply the pinned skill below. Its directory is {skill}. "
            + skill_note + "\n\n"
            + (skill / "SKILL.md").read_text()
        )
    else:
        instructions += " No pinned skill is supplied. Work directly from repository source."

    installed = [
        Path.home() / location / "skills/project-onboarding-brief/SKILL.md"
        for location in (".agents", ".codex")
    ]
    disabled_skills = ", ".join(
        "{path=" + json.dumps(str(path)) + ",enabled=false}" for path in installed if path.is_file()
    )

    command = [
        "codex", "-a", "never", "exec", "--ephemeral", "--ignore-user-config",
        "--enable", "skip_host_skill_discovery", "--disable", "plugins",
        "--enable", "omit_skill_descriptions", "-c", f"skills.config=[{disabled_skills}]",
        "--disable", "skill_search", "-c", 'web_search="disabled"',
        "-c", f'model_reasoning_effort="{effort}"',
        "-c", "developer_instructions=" + json.dumps(instructions, ensure_ascii=False),
        "-m", model, "-s", "workspace-write", "--add-dir", str(folder),
        "--json", "--color", "never", "-o", str(folder / "final.md"), "-",
    ]
    if prompt is None:
        prompt = PROMPT.format(workflow=CASES[case][1])
    (folder / "prompt.txt").write_text(prompt)
    start = time.monotonic()
    with (folder / "events.jsonl").open("w") as stdout, (folder / "stderr.log").open("w") as stderr:
        try:
            result = subprocess.run(
                command, input=prompt, text=True, cwd=target, stdout=stdout, stderr=stderr, timeout=timeout,
            )
            code = result.returncode
        except subprocess.TimeoutExpired:
            code = 124
    status = run_checked(["git", "status", "--porcelain"], target)
    events = []
    for line in (folder / "events.jsonl").read_text().splitlines():
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    turns = [event for event in events if event.get("type") == "turn.completed"]
    failures = [event.get("error", {}).get("message") for event in events if event.get("type") == "turn.failed"]
    installed_skill_accesses = [
        event["item"].get("command", "")
        for event in events
        if event.get("type") == "item.started"
        and event.get("item", {}).get("type") == "command_execution"
        and INSTALLED_SKILL_PATH.search(event["item"].get("command", ""))
    ]
    report = folder / "ONBOARDING.md"
    if skill_artifacts is None:
        skill_artifacts = ("brief.json", "evidence.json") if skill else ()
    missing_artifacts = [
        name for name in ("ONBOARDING.md", *skill_artifacts)
        if not (folder / name).is_file() or not (folder / name).stat().st_size
    ]
    record = {
        "case": case,
        "arm": arm,
        "target_commit": target_commit or CASES[case][0],
        "skill_commit": skill_commit,
        "model": model,
        "effort": effort,
        "exit_code": code,
        "turn_error": failures[-1] if failures else None,
        "wall_seconds": round(time.monotonic() - start, 1),
        "usage": turns[-1].get("usage") if turns else None,
        "session_id": next((event["thread_id"] for event in events if event.get("type") == "thread.started"), None),
        "report_created": report.is_file() and report.stat().st_size > 0,
        "missing_artifacts": missing_artifacts,
        "installed_skill_accesses": len(installed_skill_accesses),
        "target_status": status,
    }
    if repeat is not None:
        record["repeat"] = repeat
    (folder / "run.json").write_text(json.dumps(record, indent=2) + "\n")
    print(json.dumps(record), flush=True)
    return code == 0 and bool(turns) and not missing_artifacts and not status and not installed_skill_accesses


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for case in CASES:
        parser.add_argument(f"--{case}", type=Path, required=True, help=f"Local Git repository containing the {case} commit")
    parser.add_argument("--output", type=Path, required=True, help="New directory for run artifacts")
    parser.add_argument("--model", default=MODEL)
    parser.add_argument("--effort", choices=("low", "medium", "high"), default=EFFORT)
    parser.add_argument("--jobs", type=int, choices=range(1, 7), default=1)
    parser.add_argument("--case", action="append", choices=CASES, help="Only run these cases")
    parser.add_argument("--arm", action="append", choices=ARMS, help="Only run these arms")
    parser.add_argument("--candidate-ref", help="Local Git ref or commit for the v0.2.3 arm")
    parser.add_argument("--timeout", type=int, default=600, help="Per-session timeout in seconds")
    args = parser.parse_args()
    cases = args.case or list(CASES)
    arms = args.arm or DEFAULT_ARMS
    skill_commits = {arm: ARMS[arm] for arm in arms}
    if "v0.2.3" in skill_commits:
        if not args.candidate_ref:
            parser.error("--arm v0.2.3 requires --candidate-ref")
        try:
            commit = run_checked(["git", "rev-parse", "--verify", "--end-of-options", f"{args.candidate_ref}^{{commit}}"], ROOT)
            package = json.loads(run_checked(["git", "show", f"{commit}:package.json"], ROOT))
        except (subprocess.CalledProcessError, json.JSONDecodeError):
            parser.error("--candidate-ref must resolve to a local commit with a valid package.json")
        if not isinstance(package, dict) or package.get("version") != "0.2.3":
            parser.error("--candidate-ref must point to a project-onboarding-brief v0.2.3 commit")
        skill_commits["v0.2.3"] = commit

    output = args.output.resolve()
    output.mkdir(parents=True)
    metadata = {
        "codex": run_checked(["codex", "--version"]),
        "node": run_checked(["node", "--version"]),
        "model": args.model,
        "effort": args.effort,
        "jobs": args.jobs,
        "timeout_seconds": args.timeout,
        "cases": cases,
        "arms": arms,
        "skill_commits": skill_commits,
    }
    (output / "study.json").write_text(json.dumps(metadata, indent=2) + "\n")

    print("Preparing pinned skill builds and target checkouts", flush=True)
    skills = {}
    for arm, commit in skill_commits.items():
        if commit:
            folder = output / "_inputs" / arm
            checkout(ROOT, commit, folder)
            subprocess.run(["npm", "ci", "--no-audit", "--no-fund"], cwd=folder, check=True)
            subprocess.run(["npm", "run", "build"], cwd=folder, check=True)
            skills[arm] = folder

    # Each session gets its own checkout so an unexpected write cannot affect another arm.
    jobs = []
    for case in cases:
        commit, _ = CASES[case]
        for arm in arms:
            target = output / "_inputs" / case / arm
            checkout(getattr(args, case).resolve(), commit, target)
            jobs.append((case, arm, target))

    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        sessions = [
            pool.submit(
                run_arm, case, arm, target, skills.get(arm), skill_commits[arm],
                output, args.model, args.effort, args.timeout,
            )
            for case, arm, target in jobs
        ]
        results = [session.result() for session in sessions]
        return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
