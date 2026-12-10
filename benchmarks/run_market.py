#!/usr/bin/env python3
"""Run the preregistered v0.2.4 public-repository benchmark."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from pathlib import Path
import shutil
import subprocess

from run import EFFORT, MODEL, ROOT, checkout, run_arm, run_checked


CASES = {
    "ghostfolio": ("c26c3936fcdc7fae6e235a53937a40b951a50a0b", "Ghostfolio's CSV activity import from preview to confirmation"),
    "nest": ("3096ee7ccefed9afab2835f903ea9ad0956d62c5", "the Nest TypeScript Starter's root HTTP greeting from bootstrap through the controller and service"),
}
POB = "d5ad4e420bfd08a067c9b2e4118e04c1ac11500e"
ECC = "4adeee6732a12d1540f49a4d50a38ce8c97f9a53"
REPEATS = 3


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in CASES:
        parser.add_argument(f"--{name}", type=Path, required=True, help=f"Local checkout containing the pinned {name} revision")
    parser.add_argument("--ecc", type=Path, help="Local checkout containing the pinned ECC revision for the baseline comparison")
    parser.add_argument("--candidate-ref", help="Run only v0.2.4 at this local Git ref or commit")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--jobs", type=int, choices=range(1, 7), default=6)
    args = parser.parse_args()
    if args.candidate_ref:
        try:
            candidate = run_checked(["git", "rev-parse", "--verify", "--end-of-options", f"{args.candidate_ref}^{{commit}}"], ROOT)
            package = json.loads(run_checked(["git", "show", f"{candidate}:package.json"], ROOT))
        except (subprocess.CalledProcessError, json.JSONDecodeError):
            parser.error("--candidate-ref must resolve to a local commit with a valid package.json")
        if not isinstance(package, dict) or package.get("name") != "project-onboarding-brief" or package.get("version") != "0.2.4":
            parser.error("--candidate-ref must point to project-onboarding-brief v0.2.4")
        skill_commits = {"v0.2.4": candidate}
    else:
        if args.ecc is None:
            parser.error("--ecc is required for the baseline comparison")
        skill_commits = {"baseline": None, "v0.2.3": POB, "ecc": ECC}
    protocol = Path(__file__).with_name("market-v024.md")
    prompt_template = protocol.read_text().split("```text\n", 1)[1].split("```", 1)[0]
    prompts = {name: prompt_template.format(workflow=workflow) for name, (_, workflow) in CASES.items()}
    output = args.output.resolve()
    output.mkdir(parents=True)
    shutil.copyfile(protocol, output / "PROTOCOL.md")
    lock = {
        "protocol_sha256": sha256(protocol.read_bytes()).hexdigest(),
        "prompt_sha256": {name: sha256(prompt.encode()).hexdigest() for name, prompt in prompts.items()},
        "target_commits": {name: data[0] for name, data in CASES.items()},
        "skill_commits": skill_commits,
        "model": MODEL,
        "effort": EFFORT,
        "codex": run_checked(["codex", "--version"]),
        "build_node": run_checked(["node", "--version"]),
        "repeats": REPEATS,
        "jobs": args.jobs,
        "timeout_seconds": 600,
    }
    (output / "study.json").write_text(json.dumps(lock, indent=2) + "\n")
    for name, prompt in prompts.items():
        (output / f"prompt-{name}.txt").write_text(prompt)

    skills_root = output / "_inputs" / "skills"
    skills_root.mkdir(parents=True)
    skills = {"baseline": None}
    for arm, commit in skill_commits.items():
        if arm == "baseline":
            continue
        skill = skills_root / arm
        if arm == "ecc":
            skill.mkdir()
            skill_path = f"{commit}:skills/codebase-onboarding/SKILL.md"
            (skill / "SKILL.md").write_bytes(subprocess.check_output(["git", "show", skill_path], cwd=args.ecc))
        else:
            checkout(ROOT, commit, skill)
            subprocess.run(["npm", "ci", "--no-audit", "--no-fund"], cwd=skill, check=True)
            subprocess.run(["npm", "run", "build"], cwd=skill, check=True)
        skills[arm] = skill

    rounds = []
    for repeat in range(1, REPEATS + 1):
        round_output = output / f"round-{repeat}"
        for case, (commit, _) in CASES.items():
            for arm in skill_commits:
                target = output / "_inputs" / f"round-{repeat}" / case / arm
                checkout(getattr(args, case).resolve(), commit, target)
                rounds.append((case, arm, target, repeat, round_output))

    print(f"Locked protocol and inputs; launching {len(rounds)} sessions", flush=True)

    def run(job):
        case, arm, target, repeat, round_output = job
        return run_arm(
            case, arm, target, skills[arm], skill_commits[arm], round_output, MODEL, EFFORT, lock["timeout_seconds"],
            prompt=prompts[case], target_commit=CASES[case][0], repeat=repeat,
            skill_artifacts=() if arm == "ecc" else None,
            skill_note="Write any optional CLAUDE.md into your assigned output directory." if arm == "ecc" else None,
        )

    with ThreadPoolExecutor(max_workers=args.jobs) as executor:
        results = list(executor.map(run, rounds))
    return 0 if all(results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
