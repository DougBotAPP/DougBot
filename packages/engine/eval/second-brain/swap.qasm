OPENQASM 3.0;
include "stdgates.inc";
// Input registers q[1..3] and q[4..6] hold the normalized query and document.
qubit[7] q;
h q[0];
cswap q[0], q[1], q[4];
cswap q[0], q[2], q[5];
cswap q[0], q[3], q[6];
h q[0];
