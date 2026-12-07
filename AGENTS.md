# Ash IDE repository instructions

Keep Ash IDE local-first, desktop-only, and terminal-first. Check the applicable
product decision, source provenance, and acceptance criteria before changing
retained Orca workflows. Treat the separate pinned Orca checkout as a
read-only reference. Never use real user repositories, credentials or browser
profiles as test fixtures.

Verify root, HEAD, current remote, staged changes and affected owner work.
Use canonical main by default. With one designated writer, routine independently
reviewed and locally verified changes may be staged by explicit path, committed,
and fast-forward pushed directly to main. Verify required CI on the actual
pushed SHA; follow any mandatory pre-merge rules. Use an isolated worktree
only for a concrete ownership, divergence, policy or risk reason. Never reset
or clean unrelated work, force-push, or bypass a branch rule. Changes to how
the application integrates a user's Run are separate and retain explicit approval.

Verify affected user workflows on the actual build. Keep Linux hands-on proof
distinct from other platforms' CI. Source tests are not packaged application
evidence. Independent review uses a fresh session with a disposable candidate
copy, exact candidate identity and task-specific permissions. A copy is not a
sandbox. No credentials or private artifacts in public Git. Do not weaken
product safety, sandbox, recovery, data ownership or release safeguards.
