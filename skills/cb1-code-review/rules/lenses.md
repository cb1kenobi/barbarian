# Review lenses

Code-level checks (language focus, failure cleanup) find defects inside a function. The lenses below
find the defects that live between functions, or between the code and its user, and are where most
missed findings come from. Apply every lens that fits the change; for each, write a concrete
hypothesis before deciding it does not apply.

## User journey

Follow the change the way its user meets it: the README or quick start on a fresh machine with no
config, `--help`, the first command, the error message for the most common mistake. A command that
fails before it can show the setup instructions, or docs that skip a required step, is a finding even
when every function is correct.

## Secrets and credentials

Trace every token, password, or key from where it is read to everywhere it can go: child process
environments (including package managers and shells that only discover or bootstrap something), log
lines, error messages, URLs, crash reports, files written to disk. An inherited environment is the
usual leak.

## Untrusted input includes your own server

Responses from a network service, files on disk, subprocess output and environment variables are
input. Check that each is validated before the code acts on it, and that a malformed success response
cannot be read as success (a false "submitted", "member", or "already done").

## Operational paths

Exercise the paths operators take, not only the happy path:

- dry runs, retries, and re-running after success (the version is already published, the file already
  exists, the lock is already held);
- partial completion and resuming after it;
- manual workflow inputs and their defaults;
- behaviour when a dependency is missing, offline, slow, or out of quota.

## Interrupts and lifecycle

What happens on Ctrl-C, a second Ctrl-C, SIGTERM, a closed terminal, a timeout, or a crash mid-step?
Follow the conventions users rely on: a second Ctrl-C stops the program. Check that each cleanup runs,
or deliberately does not, and that a signal relayed by a wrapper is not handled twice.

## Measurement validity

For benchmarks, metrics, health checks and tests, ask whether the code measures what its name says:

- Can a measured iteration silently do nothing, such as a read that finds no entry or an early return
  counted as success?
- Is the input deterministic? Wall-clock values and unseeded randomness change results under the same
  name.
- Does the label match the operation?

When the result is published or gates a decision, a measurement defect is a correctness finding, not a nit.

A test that passes before the change is not evidence.

## Symmetry

When the change fixes or introduces a pattern in one place, search the diff and its neighbours for the
same pattern. A fix applied to one of three sites is a finding on the other two.

## Environment differences

Check the assumptions that hold on the author's machine and in CI but not for every user:

- tmpfs `/tmp`, case-insensitive filesystems, Windows paths and signals;
- container PID namespaces, missing optional tools, and different shells;
- a CI runner that differs from a developer's laptop.

## Moved code

Code moved or renamed in the diff is in scope when the move changes its consequences: newly published,
newly on a hot path, newly reachable by untrusted input, or newly part of a stable contract such as
published benchmark ids or API names.
