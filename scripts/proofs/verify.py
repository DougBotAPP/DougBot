"""Run with python3 scripts/proofs/verify.py and a local Z3 shared library."""

import ctypes
import json
import re
from ctypes.util import find_library
from pathlib import Path

library = find_library("z3")
if not library:
    raise SystemExit("Install the Z3 shared library (libz3) to run these checks.")
z3 = ctypes.CDLL(library)
ptr = ctypes.c_void_p


def bind(name, result, *args):
    function = getattr(z3, "Z3_" + name)
    function.restype, function.argtypes = result, args
    return function


def solve(model):
    config = bind("mk_config", ptr)()
    context = bind("mk_context", ptr, ptr)(config)
    bind("del_config", None, ptr)(config)
    try:
        evaluate = bind("eval_smtlib2_string", ctypes.c_char_p, ptr, ctypes.c_char_p)
        return evaluate(context, model.encode()).decode().splitlines()
    finally:
        bind("del_context", None, ptr)(context)
        # SMT-LIB set-option can outlive its context, including a previous model's timeout.
        bind("global_param_reset_all", None)()


def check(path):
    model = path.read_text()
    names = re.findall(r'^\(echo "([^"]+)"\)$', model, re.MULTILINE)
    if not names or len(set(names)) != len(names) or len(names) != model.count("(check-sat)"):
        raise ValueError(f"{path} needs one distinct name per obligation")
    # Each push ends with an assertion negating the claim. Check the premises
    # first so contradictory assumptions cannot prove an arbitrary property.
    blocks = model.split("(check-sat)")
    for index, name in enumerate(names):
        block = blocks[index]
        start = block.rfind("\n(assert ")
        if not 0 <= block.rfind("\n(push)") < start:
            raise ValueError(f"{path} missing push or negated assertion for {name}")
        blocks[index] = block[:start] + "\n(check-sat)" + block[start:]
    lines = solve("(check-sat)".join(blocks))
    if lines[::3] != names or len(lines) != 3 * len(names):
        raise ValueError(f"{path} returned unexpected output: {lines}")
    for index, verdict in enumerate(lines[2::3]):
        premises = lines[3 * index + 1]
        if premises != "sat":
            raise ValueError(f"{path} invalid premises for {names[index]} ({premises})")
        if verdict == "sat":
            # Replay through the failed check, before its pop, to obtain a witness.
            prefix = "(check-sat)".join(model.split("(check-sat)")[:index + 1])
            witness = solve(prefix + "(check-sat)\n(get-model)")
            details = "\n".join(witness[2 * index + 2:])
            raise ValueError(f"{path} counterexample for {names[index]}\n{details}")
        if verdict != "unsat":
            raise ValueError(f"{path} unresolved obligation {names[index]} ({verdict})")
    return dict(zip(names, lines[2::3]))


if __name__ == "__main__":
    models = sorted(Path(__file__).parent.glob("*.smt2"))
    if not models:
        raise SystemExit("Missing SMT-LIB models")
    results = {file.stem: check(file) for file in models}
    version = bind("get_full_version", ctypes.c_char_p)().decode()
    print(json.dumps({"z3": version, "negated_obligations": results}, indent=2))
