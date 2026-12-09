/**
 * Split a Firebird SQL script into statements the way isql does:
 *
 * - statements end with the current terminator (`;` by default);
 * - `SET TERM <new> <old>` changes the terminator, so PSQL bodies
 *   (procedures, triggers, EXECUTE BLOCK) can contain `;`;
 * - terminators inside '...' / "..." literals, Q-strings (q'{...}') and
 *   comments are ignored;
 * - isql-only commands (SET SQL DIALECT, SET NAMES, COMMIT, ...) are dropped,
 *   since they are not DSQL and the migrator manages transactions itself.
 *
 * drizzle-kit style files that use `--> statement-breakpoint` are split on
 * that marker instead.
 */
export function splitStatements(script: string): string[] {
	if (script.includes('--> statement-breakpoint')) {
		return script
			.split('--> statement-breakpoint')
			.map((s) => s.trim().replace(/;\s*$/, ''))
			.filter((s) => !isBlank(s));
	}

	const statements: string[] = [];
	let terminator = ';';
	let start = 0;
	let i = 0;
	const n = script.length;

	const finish = (end: number) => {
		const text = script.slice(start, end).trim();
		start = end + terminator.length;
		if (isBlank(text)) return;
		const setTerm = /^set\s+term\s+(\S+)\s*$/i.exec(stripComments(text));
		if (setTerm) {
			terminator = setTerm[1]!;
			return;
		}
		if (!isIsqlCommand(text)) statements.push(text);
	};

	while (i < n) {
		const ch = script[i]!;
		const next = script[i + 1];
		if (ch === '-' && next === '-') {
			const end = script.indexOf('\n', i);
			i = end === -1 ? n : end + 1;
		} else if (ch === '/' && next === '*') {
			const end = script.indexOf('*/', i + 2);
			i = end === -1 ? n : end + 2;
		} else if ((ch === 'q' || ch === 'Q') && next === "'" && i + 2 < n && !/[\w$]/.test(script[i - 1] ?? '')) {
			// Q-string: q'<open> ... <close>'
			const open = script[i + 2]!;
			const close = ({ '(': ')', '[': ']', '{': '}', '<': '>' } as Record<string, string>)[open] ?? open;
			const end = script.indexOf(`${close}'`, i + 3);
			i = end === -1 ? n : end + 2;
		} else if (ch === "'" || ch === '"') {
			let j = i + 1;
			while (j < n) {
				if (script[j] === ch) {
					if (script[j + 1] === ch) j += 2; // doubled quote
					else break;
				} else j++;
			}
			i = j + 1;
		} else if (script.startsWith(terminator, i)) {
			finish(i);
			i = start;
		} else {
			i++;
		}
	}
	finish(n);
	return statements;
}

function stripComments(text: string): string {
	return text.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
}

function isBlank(text: string): boolean {
	return stripComments(text) === '';
}

const ISQL_COMMANDS =
	/^(commit|rollback)(\s+work)?$|^set\s+(sql\s+dialect|names|autoddl|list|echo|bail|stats|plan|planonly|count|warnings|heading|width|blob|blobdisplay|time|sqlda_display|exec_path_display|explain|maxrows|keep_tran_params|per_table_stats|local_timeout|wng)\b|^(connect|create\s+database|show|input|output|quit|exit)\b/i;

function isIsqlCommand(text: string): boolean {
	return ISQL_COMMANDS.test(stripComments(text).replace(/\s+/g, ' '));
}
