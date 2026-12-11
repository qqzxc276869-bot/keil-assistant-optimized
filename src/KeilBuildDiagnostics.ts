import * as path from 'path';

interface KeilBuildDiagnostic {
    file: string;
    line: number;
    column: number;
    severity: string;
    code?: string;
    message: string;
}

/** Keil reports paths relative to the project file, even in a larger VS Code workspace. */
export function parseKeilBuildDiagnostics(log: string, projectDirectory: string): KeilBuildDiagnostic[] {
    const result: KeilBuildDiagnostic[] = [];
    for (const line of log.split(/\r?\n/)) {
        // ARMCC / armasm, armclang / GCC, and both Keil C51 diagnostic formats.
        const arm = /^(.+)\((\d+)(?:,\s*(\d+))?\):\s*(error|warning):?\s+(?:(#[\w-]+|[a-z]\d+[a-z]?):\s*)?(.+)$/i.exec(line);
        const clang = arm ? undefined : /^(.+?):(\d+)(?::(\d+))?:\s*(?:fatal\s+)?(error|warning):\s*(.+)$/i.exec(line);
        const c51 = arm || clang ? undefined : /^\*{3}\s+(error|warning)\s+([a-z]\d+)\s+in line\s+(\d+)\s+of\s+(.+?):\s*(.+)$/i.exec(line);
        let problem: KeilBuildDiagnostic;
        if (arm) {
            problem = { file: arm[1], line: +arm[2], column: +(arm[3] || 1), severity: arm[4],
                code: arm[5], message: arm[6] };
        } else if (clang) {
            problem = { file: clang[1], line: +clang[2], column: +(clang[3] || 1), severity: clang[4], message: clang[5] };
        } else if (c51) {
            problem = { file: c51[4], line: +c51[3], column: 1, severity: c51[1], code: c51[2], message: c51[5] };
        } else {
            continue;
        }
        const reportedPath = problem.file.trim().replace(/^"(.*)"$/, '$1');
        if (!reportedPath || problem.line < 1 || problem.column < 1) { continue; }
        problem.file = path.resolve(projectDirectory, reportedPath.replace(/[\\/]/g, path.sep));
        problem.severity = problem.severity.toLowerCase();
        result.push(problem);
    }
    return result;
}
