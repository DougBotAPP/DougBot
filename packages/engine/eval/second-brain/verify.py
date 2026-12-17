"""Compare the engine's exact overlap with a seven-qubit OpenQASM 3 SWAP test on a CPU."""
from pathlib import Path
import json
import subprocess

import numpy as np
from qiskit import qasm3
from qiskit.quantum_info import Statevector

here = Path(__file__).resolve().parent
circuit = qasm3.load(str(here / "swap.qasm"))
rng = np.random.default_rng(42)
samples = [(np.eye(8)[0], np.eye(8)[i]) for i in range(8)]
samples.extend((rng.random(8), rng.random(8)) for _ in range(120))
pairs = [[(v / np.linalg.norm(v)).tolist() for v in sample] for sample in samples]
result = subprocess.run(
    ["bun", "-e", """
      import {swapFidelity} from "../../src/context/second-brain";
      console.log(JSON.stringify(JSON.parse(await Bun.stdin.text()).map(([a,b]) => swapFidelity(a,b))));
    """],
    cwd=here, input=json.dumps(pairs), text=True, capture_output=True, check=True,
)
errors = []
for (a, b), expected in zip(pairs, json.loads(result.stdout), strict=True):
    # Qiskit numbers qubits from the least significant bit, with the ancilla first.
    initial = Statevector(np.kron(b, np.kron(a, [1., 0.])))
    p_zero = initial.evolve(circuit).probabilities([0])[0]
    errors.append(abs(2 * p_zero - 1 - expected))
print(f"{len(errors)} pairs, maximum absolute error {max(errors):.3g}")
if max(errors) > 1e-12:
    raise SystemExit(1)
