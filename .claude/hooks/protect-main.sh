#!/bin/bash
# Claude Code PreToolUse hook (Bash): block git commit/push to the repo's default branch,
# and --no-verify (which would skip the git hooks in .githooks).
# Complements the git hooks: this one also stops the attempt before git runs and covers --no-verify.
# Exit 2 + stderr = block and tell Claude why. Exit 0 = allow.
input=$(cat)
cmd=$(jq -r '.tool_input.command // ""' <<<"$input")
cwd=$(jq -r '.cwd // ""' <<<"$input")
[ -n "$cwd" ] && cd "$cwd" 2>/dev/null

# Fast path: nothing git commit/push related.
grep -Eq '\bgit\b.*\b(commit|push)\b' <<<"$cmd" || exit 0

block() { echo "Blocked by protect-main hook: $1" >&2; exit 2; }

# Split compound commands and check each segment.
while IFS= read -r seg; do
	seg=$(sed -E 's/^[[:space:]]+//' <<<"$seg")
	[[ "$seg" =~ (^|[[:space:]])git([[:space:]]|$) ]] || continue

	# Honor `cd <dir>` earlier in the chain and `git -C <dir>`.
	if [[ "$seg" =~ ^cd[[:space:]]+([^[:space:]]+) ]]; then
		d="${BASH_REMATCH[1]}"; d="${d/#\~/$HOME}"; cd "$d" 2>/dev/null
		continue
	fi
	dir="."
	[[ "$seg" =~ git[[:space:]]+-C[[:space:]]+([^[:space:]]+) ]] && dir="${BASH_REMATCH[1]/#\~/$HOME}"

	# --no-verify skips the git hooks; `git commit -n` is the same flag (`git push -n` is --dry-run).
	# Only when the segment is itself a git command (optionally after VAR=value), not text that mentions it.
	if [[ "$seg" =~ ^([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*[[:space:]]+)*git[[:space:]] ]]; then
		[[ "$seg" =~ (^|[[:space:]])--no-verify([[:space:]=]|$) ]] && block "--no-verify is not allowed: it skips the git hooks in .githooks."
		[[ "$seg" =~ git([[:space:]]+-C[[:space:]]+[^[:space:]]+)?[[:space:]]+commit([[:space:]].*)?[[:space:]]-n([[:space:]]|$) ]] &&
			block "git commit -n (--no-verify) is not allowed: it skips the git hooks in .githooks."
	fi

	git -C "$dir" rev-parse --is-inside-work-tree >/dev/null 2>&1 || continue
	top=$(git -C "$dir" rev-parse --show-toplevel)

	def=$(git -C "$dir" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null)
	protected="${def#origin/}"
	[ -z "$protected" ] && protected="main master"
	cur=$(git -C "$dir" branch --show-current)
	is_protected() { for p in $protected; do [ "$1" = "$p" ] && return 0; done; return 1; }

	if [[ "$seg" =~ git([[:space:]]+-C[[:space:]]+[^[:space:]]+)?[[:space:]]+commit([[:space:]]|$) ]]; then
		[[ "$seg" =~ --help ]] && continue
		is_protected "$cur" && block "committing to '$cur' is not allowed. Create a feature branch first (git switch -c <name>). If the default branch is detected wrongly, run: git remote set-head origin --auto"
	fi

	if [[ "$seg" =~ git([[:space:]]+-C[[:space:]]+[^[:space:]]+)?[[:space:]]+push([[:space:]]|$) ]]; then
		[[ "$seg" =~ (--dry-run|(^|[[:space:]])-n([[:space:]]|$)|--help) ]] && continue
		[[ "$seg" =~ (--all|--mirror) ]] && block "git push --all/--mirror would update '$protected'."
		args=$(sed -E 's/.*git([[:space:]]+-C[[:space:]]+[^[:space:]]+)?[[:space:]]+push//' <<<"$seg")
		positional=()
		for a in $args; do [[ "$a" == -* ]] || positional+=("$a"); done
		if [ ${#positional[@]} -le 1 ]; then
			# `git push` or `git push <remote>`: pushes the current branch.
			is_protected "$cur" && block "pushing '$cur' is not allowed. Push a feature branch and open a PR."
		else
			for ref in "${positional[@]:1}"; do
				ref="${ref#+}"; dst="${ref##*:}"; dst="${dst#refs/heads/}"
				[ "$dst" = "HEAD" ] && dst="$cur"
				is_protected "$dst" && block "pushing to '$dst' is not allowed. Push a feature branch and open a PR."
			done
		fi
	fi
done < <(perl -pe 's/(&&|\|\||;|\|)/\n/g' <<<"$cmd")
exit 0
