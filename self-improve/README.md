# AINA self-improvement loop (human-in-the-loop)

This folder documents how AINA improves over time *safely*. The app does **not**
rewrite or deploy its own code. Instead it records the problems it runs into, and
a human runs a review cycle with a coding agent that proposes changes as pull
requests you approve. The one gate that keeps this safe is that a person reviews
and merges every code change.

## How it works

1. **The app logs its own issues.** Provider failures and recoveries, circuit
   breaker events, and server errors are appended to
   `backend/logs/self-improve.jsonl` (local only, git-ignored). This happens
   automatically while the app runs.

2. **You generate a digest.** Either:
   - run `node scripts/self-improve-digest.js` from the `backend` folder, which
     prints the digest and writes `self-improve/DIGEST.md`; or
   - open Report Studio, expand **System health & self-healing**, and click
     **Download issue digest**.

   The digest groups raw issues into recurring patterns, most frequent first, so
   you can see what actually keeps going wrong rather than one-off noise.

3. **You hand the digest to a coding agent.** Open the repository with a coding
   agent (for example Claude Code) and give it a prompt like:

   > Here is AINA's self-improvement issue digest (self-improve/DIGEST.md).
   > Investigate the top recurring issues against the codebase, and open a pull
   > request that fixes the most impactful ones. Keep changes small and focused,
   > explain each change, add a test where sensible, and do not touch secrets or
   > env files. Do not merge; leave the PR for me to review.

4. **You review and merge.** Read the pull request, run it, and merge only what
   you agree with. Nothing ships without your approval.

## Why not full autonomy

An app that edits and runs its own code is, by definition, a program that can run
arbitrary code on your machine. AINA ingests documents and web pages that you do
not control, which is a classic prompt-injection surface, so a self-rewriting
agent could be steered into harmful changes. Routing the improvements through a
digest, a coding agent, and a human-reviewed pull request keeps all the value of
"it gets better over time" without that risk. For a tool that handles medical and
scientific material, that trade is the right one.

## What is already automatic (and safe)

Separately from this loop, AINA already heals itself at runtime within fixed
bounds: it retries transient failures, fails over across providers, drops a
repeatedly failing provider with a circuit breaker and retries it after a
cooldown, falls back from a primary model to a lighter one when quota is spent,
and biases routing toward the provider performing best. Those are configuration
and routing behaviours, not code changes, so they are safe to run on their own.
