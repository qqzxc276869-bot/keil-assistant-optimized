import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { parseKeilBuildDiagnostics } from './KeilBuildDiagnostics';
import { getLauncherFilePath } from './KeilWorkspaceLauncher';

export interface KeilToolGroupInfo {
    name: string;
    excludedFromBuild: boolean;
    files: Array<{
        path: string;
        includedInBuild: boolean;
    }>;
}

export interface KeilToolDownloadInfo {
    mode: string;
    driver: string;
    driverLabel: string;
    autoDetect: boolean;
    usbStatus: string;
    usbDetail?: string;
}

export interface KeilToolTargetInfo {
    name: string;
    isActiveTarget: boolean;
    toolchain: string;
    device?: string;
    outputDirectory?: string;
    includePaths: string[];
    defines: string[];
    downloadTool?: KeilToolDownloadInfo;
    groups?: KeilToolGroupInfo[];
}

export interface KeilToolProjectInfo {
    name: string;
    projectPath: string;
    launcherPath?: string;
    isActiveProject: boolean;
    activeTargetName?: string;
    buildLogPath: string;
    targets: KeilToolTargetInfo[];
}

export interface KeilBuildRunResult {
    success: boolean;
    mode: 'build' | 'rebuild';
    projectName: string;
    projectPath: string;
    targetName: string;
    logPath: string;
    logUpdated: boolean;
    errorMessage?: string;
}

export interface KeilDownloadRunResult {
    success: boolean;
    projectName: string;
    projectPath: string;
    targetName: string;
    logPath: string;
    logUpdated: boolean;
    buildSucceeded?: boolean;
    driverLabel?: string;
    errorMessage?: string;
}

export interface KeilSelectTargetResult {
    projectName: string;
    projectPath: string;
    targetName: string;
    downloadTool?: KeilToolDownloadInfo;
}

export interface KeilLanguageModelHost {
    waitForReady(): Promise<void>;
    getProjectsInfo(projectQuery?: string, includeFiles?: boolean): Promise<KeilToolProjectInfo[]>;
    resolveProjectTarget(projectQuery?: string, targetQuery?: string): Promise<{
        projectName: string;
        projectPath: string;
        targetName: string;
        buildLogPath: string;
        downloadTool?: KeilToolDownloadInfo;
    }>;
    buildTarget(projectQuery: string | undefined, targetQuery: string | undefined, rebuild: boolean): Promise<KeilBuildRunResult>;
    downloadTarget(
        projectQuery: string | undefined,
        targetQuery: string | undefined,
        options?: { buildBeforeDownload?: boolean; rebuildBeforeDownload?: boolean }
    ): Promise<KeilDownloadRunResult>;
    selectTargetAndTool(
        projectQuery?: string,
        targetQuery?: string,
        downloadTool?: string
    ): Promise<KeilSelectTargetResult>;
}

export interface GetProjectInfoInput {
    project?: string;
    includeFiles?: boolean;
}

export interface BuildProjectInput {
    project?: string;
    target?: string;
    rebuild?: boolean;
}

export interface DownloadProjectInput {
    project?: string;
    target?: string;
    buildBeforeDownload?: boolean;
    rebuildBeforeDownload?: boolean;
}

export interface GetBuildLogInput {
    project?: string;
    maxChars?: number;
}

export interface SelectTargetInput {
    project?: string;
    target?: string;
    downloadTool?: string;
}

interface LanguageModelTextPartCtor {
    new (value: string): unknown;
}

interface LanguageModelToolResultCtor {
    new (content: unknown[]): unknown;
}

export interface VSCodeLanguageModelApi {
    registerTool?: <T>(
        name: string,
        tool: {
            prepareInvocation?: (
                options: { input: T },
                token: vscode.CancellationToken
            ) => Promise<{
                invocationMessage?: string | vscode.MarkdownString;
                confirmationMessages?: { title: string; message: string | vscode.MarkdownString };
            }> | {
                invocationMessage?: string | vscode.MarkdownString;
                confirmationMessages?: { title: string; message: string | vscode.MarkdownString };
            };
            invoke: (
                options: { input: T },
                token: vscode.CancellationToken
            ) => Promise<unknown>;
        }
    ) => vscode.Disposable;
}

export interface RegisterLanguageModelRuntime {
    lm?: VSCodeLanguageModelApi;
    LanguageModelToolResult?: LanguageModelToolResultCtor;
    LanguageModelTextPart?: LanguageModelTextPartCtor;
}

const DEFAULT_LOG_MAX_CHARS = 12000;

export function truncateTailLog(text: string, maxChars: number = DEFAULT_LOG_MAX_CHARS): {
    text: string;
    truncated: boolean;
} {
    const limit = Math.max(500, Math.min(50000, Math.floor(maxChars || DEFAULT_LOG_MAX_CHARS)));
    if (text.length <= limit) {
        return { text, truncated: false };
    }
    return {
        text: `[... 已省略前面 ${text.length - limit} 个字符 ...]\n` + text.slice(text.length - limit),
        truncated: true
    };
}

export function readBuildLogSummary(
    logPath: string,
    projectDir: string,
    maxChars: number = DEFAULT_LOG_MAX_CHARS
): {
    exists: boolean;
    logPath: string;
    mtimeIso?: string;
    errorCount: number;
    warningCount: number;
    diagnostics: ReturnType<typeof parseKeilBuildDiagnostics>;
    log: string;
    truncated: boolean;
} {
    if (!fs.existsSync(logPath)) {
        return {
            exists: false,
            logPath,
            errorCount: 0,
            warningCount: 0,
            diagnostics: [],
            log: '',
            truncated: false
        };
    }
    const stat = fs.statSync(logPath);
    const raw = fs.readFileSync(logPath, 'utf8');
    const diagnostics = parseKeilBuildDiagnostics(raw, projectDir);
    const errorCount = diagnostics.filter((item) => item.severity === 'error').length;
    const warningCount = diagnostics.filter((item) => item.severity === 'warning').length;
    const tail = truncateTailLog(raw, maxChars);
    return {
        exists: true,
        logPath,
        mtimeIso: stat.mtime.toISOString(),
        errorCount,
        warningCount,
        diagnostics,
        log: tail.text,
        truncated: tail.truncated
    };
}

export function extractDownloadStages(log: string): {
    eraseDone: boolean;
    programmingDone: boolean;
    verifyOk: boolean;
    flashError?: string;
} {
    const errorLine = log.split(/\r?\n/).find((line) =>
        /Flash Download failed|^\s*Error:/i.test(line)
    );
    return {
        eraseDone: /Erase\s+Done/i.test(log),
        programmingDone: /Programming\s+Done/i.test(log),
        verifyOk: /Verify\s+(?:OK|Done)/i.test(log),
        flashError: errorLine ? errorLine.trim() : undefined
    };
}

export function matchKeilProject<T extends { label: string; uvprjFile: { path: string } }>(
    projects: readonly T[],
    activeProject: T | undefined,
    query?: string
): T {
    if (!projects.length) {
        throw new Error('当前未打开任何 Keil 工程。请先打开包含 .uvproj 或 .uvprojx 的工作区，或通过“打开 Keil 工程”加载工程。');
    }
    const trimmed = query?.trim();
    if (!trimmed) {
        return activeProject || projects[0];
    }
    const normalizedQuery = path.resolve(trimmed);
    const lowerQuery = trimmed.toLowerCase();
    const slashQuery = trimmed.replace(/\\/g, '/').toLowerCase();

    const exactPath = projects.find((project) =>
        (process.platform === 'win32'
            ? path.resolve(project.uvprjFile.path).toLowerCase() === normalizedQuery.toLowerCase()
            : path.resolve(project.uvprjFile.path) === normalizedQuery)
    );
    if (exactPath) { return exactPath; }

    const exactLabel = projects.filter((project) =>
        project.label.toLowerCase() === lowerQuery ||
        path.basename(project.uvprjFile.path).toLowerCase() === lowerQuery
    );
    if (exactLabel.length === 1) { return exactLabel[0]; }
    if (exactLabel.length > 1) {
        throw new Error(`匹配到多个同名 Keil 工程，请传入完整路径：${exactLabel.map((item) => item.uvprjFile.path).join(' ; ')}`);
    }

    const suffixMatches = projects.filter((project) =>
        project.uvprjFile.path.replace(/\\/g, '/').toLowerCase().endsWith('/' + slashQuery) ||
        project.uvprjFile.path.toLowerCase().includes(lowerQuery)
    );
    if (suffixMatches.length === 1) { return suffixMatches[0]; }
    if (suffixMatches.length > 1) {
        throw new Error(`匹配到多个 Keil 工程，请传入更精确的路径：${suffixMatches.map((item) => item.uvprjFile.path).join(' ; ')}`);
    }

    throw new Error(`找不到匹配的 Keil 工程 "${trimmed}"。当前已打开的工程：${projects.map((item) => `${item.label} (${item.uvprjFile.path})`).join(' ; ')}`);
}

export function matchKeilTarget<T extends { targetName: string }>(
    targets: readonly T[],
    activeTarget: T | undefined,
    projectName: string,
    query?: string
): T {
    if (!targets.length) {
        throw new Error(`Keil 工程 ${projectName} 中没有可用的编译目标（Target）。`);
    }
    const trimmed = query?.trim();
    if (!trimmed) {
        return activeTarget || targets[0];
    }
    const lowerQuery = trimmed.toLowerCase();
    const exact = targets.find((target) => target.targetName.toLowerCase() === lowerQuery);
    if (exact) { return exact; }
    throw new Error(`工程 ${projectName} 中找不到编译目标 "${trimmed}"。可用目标：${targets.map((item) => item.targetName).join(', ')}`);
}

export function getExistingLauncherPath(uvprojPath: string): string | undefined {
    const launcherPath = getLauncherFilePath(uvprojPath);
    return fs.existsSync(launcherPath) ? launcherPath : undefined;
}

export function createKeilLanguageModelTools(
    host: KeilLanguageModelHost,
    runtime?: RegisterLanguageModelRuntime
) {
    const api = runtime || (vscode as unknown as RegisterLanguageModelRuntime);
    const makeResult = (payload: unknown) => {
        const text = typeof payload === 'string' ? payload : JSON.stringify(payload, undefined, 2);
        const ResultCtor = api.LanguageModelToolResult;
        const TextPartCtor = api.LanguageModelTextPart;
        if (ResultCtor && TextPartCtor) {
            return new ResultCtor([new TextPartCtor(text)]);
        }
        return { content: [{ value: text }] };
    };

    const tools: Array<{
        name: string;
        tool: {
            prepareInvocation?: (options: { input: any }, token: vscode.CancellationToken) => Promise<any>;
            invoke: (options: { input: any }, token: vscode.CancellationToken) => Promise<unknown>;
        };
    }> = [
        {
            name: 'keil_get_project_info',
            tool: {
                async prepareInvocation(options: { input: GetProjectInfoInput }) {
                    const targetLabel = options.input?.project ? `（${options.input.project}）` : '';
                    return {
                        invocationMessage: `正在读取 Keil 工程信息${targetLabel}...`
                    };
                },
                async invoke(options: { input: GetProjectInfoInput }) {
                    await host.waitForReady();
                    const projects = await host.getProjectsInfo(
                        options.input?.project,
                        options.input?.includeFiles !== false
                    );
                    return makeResult({
                        loadedProjectCount: projects.length,
                        projects
                    });
                }
            }
        },
        {
            name: 'keil_build',
            tool: {
                async prepareInvocation(options: { input: BuildProjectInput }) {
                    const modeLabel = options.input?.rebuild ? '重新编译' : '编译';
                    try {
                        await host.waitForReady();
                        const resolved = await host.resolveProjectTarget(options.input?.project, options.input?.target);
                        return {
                            invocationMessage: `正在${modeLabel} Keil 工程：${resolved.projectName} / ${resolved.targetName}`
                        };
                    } catch (error) {
                        return {
                            invocationMessage: `正在${modeLabel} Keil 工程...`
                        };
                    }
                },
                async invoke(options: { input: BuildProjectInput }) {
                    await host.waitForReady();
                    const rebuild = !!options.input?.rebuild;
                    const result = await host.buildTarget(options.input?.project, options.input?.target, rebuild);
                    const logSummary = readBuildLogSummary(result.logPath, path.dirname(result.projectPath));
                    return makeResult({
                        success: result.success,
                        mode: result.mode,
                        projectName: result.projectName,
                        projectPath: result.projectPath,
                        targetName: result.targetName,
                        logUpdated: result.logUpdated,
                        errorMessage: result.errorMessage,
                        errorCount: logSummary.errorCount,
                        warningCount: logSummary.warningCount,
                        diagnostics: logSummary.diagnostics,
                        log: result.logUpdated ? logSummary.log : (logSummary.exists ? logSummary.log : '')
                    });
                }
            }
        },
        {
            name: 'keil_download',
            tool: {
                async prepareInvocation(options: { input: DownloadProjectInput }) {
                    const actionLabel = options.input?.rebuildBeforeDownload
                        ? '重新编译并下载固件到设备'
                        : options.input?.buildBeforeDownload
                            ? '编译并下载固件到设备'
                            : '下载固件到设备';
                    try {
                        await host.waitForReady();
                        const resolved = await host.resolveProjectTarget(options.input?.project, options.input?.target);
                        const probeLine = resolved.downloadTool
                            ? `\n\n下载驱动：**${resolved.downloadTool.driverLabel}**（${resolved.downloadTool.usbStatus}）`
                            : '';
                        return {
                            invocationMessage: `正在${actionLabel}：${resolved.projectName} / ${resolved.targetName}`,
                            confirmationMessages: {
                                title: `确认${actionLabel}`,
                                message: new vscode.MarkdownString(
                                    `即将对 Keil 工程 **${resolved.projectName}** 的目标 **${resolved.targetName}** 执行**${actionLabel}**。${probeLine}`
                                )
                            }
                        };
                    } catch (error) {
                        return {
                            invocationMessage: `正在${actionLabel}...`,
                            confirmationMessages: {
                                title: `确认${actionLabel}`,
                                message: new vscode.MarkdownString(`即将执行 Keil **${actionLabel}**。`)
                            }
                        };
                    }
                },
                async invoke(options: { input: DownloadProjectInput }) {
                    await host.waitForReady();
                    const result = await host.downloadTarget(
                        options.input?.project,
                        options.input?.target,
                        {
                            buildBeforeDownload: !!options.input?.buildBeforeDownload,
                            rebuildBeforeDownload: !!options.input?.rebuildBeforeDownload
                        }
                    );
                    const logSummary = readBuildLogSummary(result.logPath, path.dirname(result.projectPath));
                    const stages = extractDownloadStages(logSummary.log);
                    return makeResult({
                        success: result.success,
                        projectName: result.projectName,
                        projectPath: result.projectPath,
                        targetName: result.targetName,
                        buildSucceeded: result.buildSucceeded,
                        driverLabel: result.driverLabel,
                        logUpdated: result.logUpdated,
                        errorMessage: result.errorMessage,
                        stages,
                        diagnostics: result.buildSucceeded === false ? logSummary.diagnostics : [],
                        log: logSummary.log
                    });
                }
            }
        },
        {
            name: 'keil_get_build_log',
            tool: {
                async prepareInvocation(options: { input: GetBuildLogInput }) {
                    const label = options.input?.project ? `（${options.input.project}）` : '';
                    return {
                        invocationMessage: `正在读取 Keil 构建日志${label}...`
                    };
                },
                async invoke(options: { input: GetBuildLogInput }) {
                    await host.waitForReady();
                    const resolved = await host.resolveProjectTarget(options.input?.project);
                    const summary = readBuildLogSummary(
                        resolved.buildLogPath,
                        path.dirname(resolved.projectPath),
                        options.input?.maxChars
                    );
                    return makeResult({
                        projectName: resolved.projectName,
                        projectPath: resolved.projectPath,
                        targetName: resolved.targetName,
                        ...summary
                    });
                }
            }
        },
        {
            name: 'keil_select_target',
            tool: {
                async prepareInvocation(options: { input: SelectTargetInput }) {
                    return {
                        invocationMessage: '正在切换 Keil 编译目标或下载工具...'
                    };
                },
                async invoke(options: { input: SelectTargetInput }) {
                    await host.waitForReady();
                    const result = await host.selectTargetAndTool(
                        options.input?.project,
                        options.input?.target,
                        options.input?.downloadTool
                    );
                    return makeResult(result);
                }
            }
        }
    ];

    return tools;
}

export function registerKeilLanguageModelTools(
    context: vscode.ExtensionContext,
    host: KeilLanguageModelHost,
    runtime?: RegisterLanguageModelRuntime
): vscode.Disposable[] {
    const api = runtime || (vscode as unknown as RegisterLanguageModelRuntime);
    const registerTool = api.lm?.registerTool;
    if (typeof registerTool !== 'function') {
        return [];
    }
    const disposables: vscode.Disposable[] = [];
    for (const entry of createKeilLanguageModelTools(host, api)) {
        const disposable = registerTool.call(api.lm, entry.name, entry.tool);
        context.subscriptions.push(disposable);
        disposables.push(disposable);
    }
    return disposables;
}
