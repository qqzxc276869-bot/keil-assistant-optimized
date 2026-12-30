import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as xml2js from 'xml2js';
import * as event from 'events';
import * as fs from 'fs';
import * as node_path from 'path';
import * as child_process from 'child_process';

import { File } from '../lib/node_utility/File';
import { ResourceManager } from './ResourceManager';
import { Time } from '../lib/node_utility/Time';
import { addFilesWithIncludePaths, addIncludeDirectoryToKeilProject, createGroupInKeilProject,
    getKeilFileType, hasMovedKeilIncludePath, readKeilDownloadConfiguration, removeFileFromKeilProject,
    removeGroupFromKeilProject, FileMove, renamedPath, renameKeilFileReferences, setKeilDownloadDriver,
    SUPPORTED_KEIL_FILE_EXTENSIONS } from './KeilProjectEditor';
import { detectDriver, probeModeKey, useAutoProbe, queryWindowsUsbDevices, driverKey, generateKeilDefaultOptions, getInstalledDebugDrivers, debugDriverLabel, getProbeConnection, WindowsUsbDevice } from './KeilDownloadTools';
import { KeilDownloadStatus } from './KeilDownloadStatus';
import { CppConfiguration, updateCppConfigurationsFile } from './CppConfigWriter';
import { CppConfigurationSync } from './CppConfigurationSync';
import { parseKeilBuildDiagnostics } from './KeilBuildDiagnostics';
import { findHeaderCandidates, HeaderSearchResult, headerSearchRoots,
    missingHeadersFromBuildLog } from './HeaderPathResolver';
import { ensureKeilLauncherFile, isKeilLauncherFile, parseKeilLauncherText,
    readKeilLauncherFile, resolveWorkspaceRootForProject, syncWindowsLauncherAssociation } from './KeilWorkspaceLauncher';
import { getExistingLauncherPath, KeilBuildRunResult, KeilDownloadRunResult, KeilLanguageModelHost,
    KeilSelectTargetResult, KeilToolDownloadInfo, KeilToolProjectInfo, KeilToolTargetInfo,
    matchKeilProject, matchKeilTarget, registerKeilLanguageModelTools } from './KeilLanguageModelTools';

export function activate(context: vscode.ExtensionContext) {

    console.log('---- keil-assistant actived ----');

    // init resource
    ResourceManager.getInstance(context);

    let onDownloadToolChanged: (() => void) | undefined;
    const prjExplorer = new ProjectExplorer(context, () => onDownloadToolChanged?.());
    const subscriber = context.subscriptions;

    const targetStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 40);
    const buildStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 39);
    const rebuildStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 38);
    const downloadStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 37);
    const rebuildDownloadStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 36);
    const downloadToolStatus = new KeilDownloadStatus(context.workspaceState, () => ResourceManager.getInstance().getArmUV4Path(),
        async (selection, stillActive) => {
            const target = prjExplorer.getTarget();
            if (target && target.project.uvprjFile.path === selection.projectPath &&
                target.targetName === selection.targetName && stillActive()) {
                await prjExplorer.syncProbe(target, stillActive);
            }
        });
    subscriber.push(targetStatus, buildStatus, rebuildStatus, downloadStatus, rebuildDownloadStatus, downloadToolStatus);
    buildStatus.text = '$(tools)';
    buildStatus.tooltip = '编译当前 Keil 目标';
    buildStatus.command = 'project.build';
    rebuildStatus.text = '$(sync)';
    rebuildStatus.tooltip = '重新编译当前 Keil 目标';
    rebuildStatus.command = 'project.rebuild';
    downloadStatus.text = '$(arrow-down) 编译下载';
    downloadStatus.tooltip = '编译成功后下载到设备';
    downloadStatus.command = 'project.buildAndDownload';
    rebuildDownloadStatus.text = '$(sync) 重新编译下载';
    rebuildDownloadStatus.tooltip = '重新编译成功后下载到设备';
    rebuildDownloadStatus.command = 'project.rebuildAndDownload';
    let hadActiveTarget: boolean | undefined;
    const updateStatusBar = () => {
        const selection = prjExplorer.getActiveSelection();
        downloadToolStatus.setTarget(selection?.targetName && /\.uvprojx$/i.test(selection.projectPath) ?
            { projectPath: selection.projectPath, targetName: selection.targetName } : undefined);
        const hasTarget = !!selection?.targetName;
        if (hasTarget !== hadActiveTarget) {
            hadActiveTarget = hasTarget;
            vscode.commands.executeCommand('setContext', 'keilAssistant.hasActiveTarget', hasTarget);
        }
        if (!selection) {
            targetStatus.text = 'Keil: 打开工程';
            targetStatus.tooltip = '打开 Keil 工程';
            targetStatus.command = 'explorer.open';
            targetStatus.show();
            buildStatus.hide();
            rebuildStatus.hide();
            downloadStatus.hide();
            rebuildDownloadStatus.hide();
            return;
        }
        const shorten = (value: string) => value.length > 18 ? value.slice(0, 17) + '…' : value;
        const targetName = selection.targetName || '无编译目标';
        targetStatus.text = `Keil: ${shorten(selection.projectName)} / ${shorten(targetName)}`;
        targetStatus.tooltip = `${selection.projectPath}\n当前目标：${targetName}\n点击切换工程或目标`;
        targetStatus.command = 'project.selectActiveTarget';
        targetStatus.show();
        if (selection.targetName) {
            buildStatus.show();
            rebuildStatus.show();
            downloadStatus.show();
            rebuildDownloadStatus.show();
        } else {
            buildStatus.hide();
            rebuildStatus.hide();
            downloadStatus.hide();
            rebuildDownloadStatus.hide();
        }
    };
    subscriber.push(prjExplorer.onDidChangeTreeData(updateStatusBar));
    updateStatusBar();

    subscriber.push(vscode.commands.registerCommand('explorer.open', async () => {

        const uri = await vscode.window.showOpenDialog({
            openLabel: '打开 Keil 工程',
            canSelectFolders: false,
            canSelectMany: false,
            filters: {
                'Keil 工程文件': ['uvproj', 'uvprojx', 'keilvscode']
            }
        });

        try {
            if (uri && uri.length > 0) {

                // load project
                const selectedPath = uri[0].fsPath;
                if (isKeilLauncherFile(selectedPath)) {
                    await prjExplorer.openFromLauncherFile(selectedPath);
                } else {
                    await prjExplorer.openProject(selectedPath);
                    await prjExplorer.rememberProject(selectedPath);
                }
            }
        } catch (error) {
            vscode.window.showErrorMessage(`打开 Keil 工程失败：${(<Error>error).message}`);
        }
    }));

    subscriber.push(vscode.commands.registerCommand('explorer.discover', () => prjExplorer.loadWorkspace(true)));

    subscriber.push(vscode.commands.registerCommand('project.addFile',
        (uri?: vscode.Uri, selectedUris?: vscode.Uri[]) => prjExplorer.addFileFromVSCode(uri, selectedUris)));
    subscriber.push(vscode.commands.registerCommand('project.addFileToGroup', (item?: FileGroup) => prjExplorer.addFileToGroup(item)));
    subscriber.push(vscode.commands.registerCommand('project.createGroup', (item?: IView) => prjExplorer.createGroup(item)));
    subscriber.push(vscode.commands.registerCommand('project.removeGroup', (item?: FileGroup) => prjExplorer.removeGroup(item)));
    subscriber.push(vscode.commands.registerCommand('project.removeFile', (item?: Source) => prjExplorer.removeFile(item)));
    subscriber.push(vscode.commands.registerCommand('project.forgetAutoAddFolder', () => prjExplorer.forgetAutoAddFolder()));
    subscriber.push(vscode.commands.registerCommand('project.createLauncher', (item?: IView) => prjExplorer.createLauncherCommand(item)));

    subscriber.push(vscode.workspace.onDidCreateFiles((event) => prjExplorer.trackCreatedFiles(event.files)));
    subscriber.push(vscode.workspace.onDidRenameFiles((event) => prjExplorer.trackRenamedFiles(event.files, initialWorkspaceLoad)));
    subscriber.push(vscode.workspace.onDidDeleteFiles((event) => prjExplorer.trackDeletedFiles(event.files)));
    let initialWorkspaceLoad: Promise<void> = Promise.resolve();
    const externalFiles = vscode.workspace.createFileSystemWatcher('**/*');
    subscriber.push(externalFiles, externalFiles.onDidCreate((uri) =>
        prjExplorer.autoAddExternalFile(uri, initialWorkspaceLoad)));
    subscriber.push(vscode.commands.registerCommand('project.syncFolder', (uri?: vscode.Uri) =>
        prjExplorer.syncExistingFolder(uri, initialWorkspaceLoad)));
    subscriber.push(vscode.workspace.onDidSaveTextDocument((document) =>
        prjExplorer.autoAddSavedFile(document, initialWorkspaceLoad)));
    if (vscode.workspace.onDidOpenTextDocument) {
        subscriber.push(vscode.workspace.onDidOpenTextDocument((document) =>
            prjExplorer.handleOpenedLauncherDocument(document, initialWorkspaceLoad)));
    }
    if (vscode.window.onDidChangeActiveTextEditor) {
        subscriber.push(vscode.window.onDidChangeActiveTextEditor((editor) =>
            editor ? prjExplorer.handleOpenedLauncherDocument(editor.document, initialWorkspaceLoad) : undefined));
    }

    subscriber.push(vscode.commands.registerCommand('project.close', (item?: IView) => prjExplorer.closeProjectFromCommand(item)));

    subscriber.push(vscode.commands.registerCommand('project.build', async (item: IView) => {
        const target = prjExplorer.getTarget(item);
        if (target && await prjExplorer.saveBuildInputs(target, '编译')) {
            prjExplorer.getLiveTarget(target)?.build();
        }
    }));

    subscriber.push(vscode.commands.registerCommand('project.rebuild', async (item: IView) => {
        const target = prjExplorer.getTarget(item);
        if (target && await prjExplorer.saveBuildInputs(target, '重新编译')) {
            prjExplorer.getLiveTarget(target)?.rebuild();
        }
    }));

    subscriber.push(vscode.commands.registerCommand('project.download', async (item: IView) => {
        const target = prjExplorer.getTarget(item);
        if (target) { (await prjExplorer.prepareDownload(target))?.download(); }
    }));
    subscriber.push(vscode.commands.registerCommand('project.selectDownloadTool', async (item?: IView) => {
        await prjExplorer.selectDownloadTool(item);
        downloadToolStatus.refresh();
    }));
    onDownloadToolChanged = () => downloadToolStatus.refresh();
    const compileAndDownload = async (item: IView | undefined, rebuild: boolean) => {
        const target = prjExplorer.getTarget(item);
        if (!target) { return; }
        if (!await prjExplorer.saveBuildInputs(target, rebuild ? '重新编译和下载' : '编译和下载')) { return; }
        const compilingTarget = prjExplorer.getLiveTarget(target);
        if (!compilingTarget) { return; }
        const compiled = rebuild ? await compilingTarget.rebuild() : await compilingTarget.build();
        if (!compiled) {
            vscode.window.showWarningMessage(`Keil ${rebuild ? '重新编译' : '编译'}未成功，已取消下载。请查看编译输出。`);
            return;
        }
        const fresh = prjExplorer.getLiveTarget(target);
        if (!fresh) {
            vscode.window.showWarningMessage('Keil 工程或目标已关闭，已取消下载。');
            return;
        }
        await (await prjExplorer.prepareDownload(fresh))?.download();
    };
    subscriber.push(vscode.commands.registerCommand('project.buildAndDownload',
        (item?: IView) => compileAndDownload(item, false)));
    subscriber.push(vscode.commands.registerCommand('project.rebuildAndDownload',
        (item?: IView) => compileAndDownload(item, true)));

    subscriber.push(vscode.commands.registerCommand('item.copyValue', (item?: IView) => {
        if (item?.tooltip === undefined) {
            vscode.window.showInformationMessage('请在 Keil 工程树中选择条目后使用“复制条目内容”。');
            return;
        }
        return vscode.env.clipboard.writeText(item.tooltip);
    }));

    subscriber.push(vscode.commands.registerCommand('project.switch', (item?: IView) => prjExplorer.switchTargetByProject(item)));
    subscriber.push(vscode.commands.registerCommand('project.selectActiveTarget', () => prjExplorer.selectActiveTarget()));
    
    subscriber.push(vscode.commands.registerCommand('project.active', (item?: IView) => prjExplorer.activeProject(item)));

    void syncWindowsLauncherAssociation({
        extensionPath: context.extensionPath,
        globalStoragePath: context.globalStoragePath,
        appRoot: vscode.env?.appRoot,
        execPath: process.execPath
    }).catch((error) => console.warn('[KeilLauncher] Failed to register Windows file association:', error));

    initialWorkspaceLoad = prjExplorer.loadWorkspace();
    registerKeilLanguageModelTools(context, prjExplorer.createLanguageModelHost(() => initialWorkspaceLoad));
    if (vscode.window.activeTextEditor) {
        void prjExplorer.handleOpenedLauncherDocument(vscode.window.activeTextEditor.document, initialWorkspaceLoad);
    }
}

export function deactivate() {
    console.log('---- keil-assistant closed ----');
}

//==================== Global Func===========================

function getMD5(data: string): string {
    const md5 = crypto.createHash('md5');
    md5.update(data);
    return md5.digest('hex');
}

function normalizedFileKey(path: string): string {
    const resolved = node_path.resolve(path);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isAutoAddSource(path: string): boolean {
    return node_path.extname(path).toLowerCase() === '.c';
}

const ignoredImportDirectories = new Set(['.git', 'node_modules', 'objects', 'listings',
    'build', 'dist', 'out', '.vscode-test']);

function ignoredImportPath(path: string, workspace: vscode.WorkspaceFolder): boolean {
    return node_path.relative(workspace.uri.fsPath, path).split(node_path.sep)
        .some((part) => ignoredImportDirectories.has(part.toLowerCase()));
}

function isPathAtOrUnder(path: string, parent: string): boolean {
    const relative = node_path.relative(normalizedFileKey(parent), normalizedFileKey(path));
    return !node_path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + node_path.sep);
}

function expandProjectLocation(location: string, folders: readonly vscode.WorkspaceFolder[],
    baseFolder = folders[0]): string {
    return location
        .replace(/\$\{workspaceFolder(?::([^}]+))?\}/g, (_match, name: string | undefined) => {
            const folder = name ? folders.find((item) => item.name === name) : baseFolder;
            return folder ? folder.uri.fsPath : '';
        })
        .replace(/\$\{env:([^}]+)\}/g, (_match, name: string) => process.env[name] || '');
}

function readXmlText(value: any): string {
    if (value === undefined || value === null) { return ''; }
    if (typeof value === 'string') { return value; }
    if (typeof value === 'object' && !Array.isArray(value) &&
        (value._ === undefined || typeof value._ === 'string')) {
        return value._ || '';
    }
    throw new Error('Keil 工程包含不支持的编译选项文本。');
}

//===============================

interface IView {

    label: string;

    prjID: string;

    icons?: { light: string, dark: string };

    tooltip?: string;

    contextVal?: string;

    getChildViews(): IView[] | undefined;
}

//===============================================

class Source implements IView {

    label: string;
    prjID: string;
    icons?: { light: string; dark: string; } | undefined;
    tooltip?: string | undefined;
    contextVal?: string | undefined = 'Source';

    //---
    readonly file: File;
    readonly enable: boolean;
    readonly targetName?: string;
    readonly groupName?: string;

    children: Source[] | undefined;

    constructor(pID: string, f: File, _enable: boolean = true, targetName?: string, groupName?: string) {
        this.prjID = pID;
        this.enable = _enable;
        this.file = f;
        this.targetName = targetName;
        this.groupName = groupName;
        if (targetName && groupName) { this.contextVal = 'ProjectSource'; }
        this.label = this.file.name;
        this.tooltip = f.path;

        let iconName = '';
        if (f.IsFile() === false) {
            iconName = 'FileWarning_16x';
        } else if (_enable === false) {
            iconName = 'FileExclude_16x';
        } else {
            iconName = this.getIconBySuffix(f.suffix.toLowerCase());
        }

        this.icons = {
            dark: iconName,
            light: iconName
        };
    }

    private getIconBySuffix(suffix: string): string {
        switch (suffix) {
            case '.c':
                return 'CFile_16x';
            case '.h':
            case '.hpp':
            case '.hxx':
            case '.hh':
            case '.inc':
                return 'CPPHeaderFile_16x';
            case '.cpp':
            case '.c++':
            case '.cxx':
            case '.cc':
                return 'CPP_16x';
            case '.s':
            case '.a51':
            case '.a66':
            case '.asm':
                return 'AssemblerSourceFile_16x';
            case '.lib':
            case '.a':
                return 'Library_16x';
            default:
                return 'Text_16x';
        }
    }

    getChildViews(): IView[] | undefined {
        return this.children;
    }
}

class FileGroup implements IView {

    label: string;
    prjID: string;
    tooltip?: string | undefined;
    contextVal?: string | undefined = 'FileGroup';
    icons?: { light: string; dark: string; };

    //----
    sources: Source[];
    readonly excludedFromBuild: boolean;
    readonly targetName: string;

    constructor(pID: string, gName: string, disabled: boolean, targetName: string) {
        this.label = gName;
        this.prjID = pID;
        this.sources = [];
        this.excludedFromBuild = disabled;
        this.targetName = targetName;
        this.tooltip = gName;
        const iconName = disabled ? 'FolderExclude_32x' : 'Folder_32x';
        this.icons = { light: iconName, dark: iconName };
    }

    getChildViews(): IView[] | undefined {
        return this.sources;
    }
}

interface KeilProjectInfo {

    prjID: string;

    vscodeDir: File;

    uvprjFile: File;

    logger: Console;

    toAbsolutePath(rePath: string): string;
    ownsHeader(path: string): Promise<boolean>;
    updateBuildDiagnostics(log: string): void;
    readonly isOpen: boolean;
}

interface uVisonInfo {
    schemaVersion: string | undefined;
}

class KeilProject implements IView, KeilProjectInfo {

    private static warnedCppConfigs: Set<string> = new Set();

    prjID: string;
    label: string;
    tooltip?: string | undefined;
    contextVal?: string | undefined = 'Project';
    icons?: { light: string; dark: string; } = {
        light: 'DeactiveApplication_16x',
        dark: 'DeactiveApplication_16x'
    };

    //-------------

    vscodeDir: File;
    uvprjFile: File;
    logger: Console;
    private logStream: fs.WriteStream;

    // uVison info
    uVsionFileInfo: uVisonInfo;

    private activeTargetName: string | undefined;
    cppConfigReady = false;
    private reloadTimer: NodeJS.Timeout | undefined;
    private watcherRestartTimer: NodeJS.Timeout | undefined;
    private watcherRestartAttempts = 0;
    private reloadPromise: Promise<void> | undefined;
    private reloadRequested = false;
    private closed = false;
    get isOpen(): boolean { return !this.closed; }
    private buildLogWatcher: fs.FSWatcher | undefined;
    private buildWatcherRestartTimer: NodeJS.Timeout | undefined;
    private buildWatcherRestartAttempts = 0;
    private sourceRefreshTimer: NodeJS.Timeout | undefined;
    private buildDiagnostics?: vscode.DiagnosticCollection;

    protected _event: event.EventEmitter;
    protected watcher: fs.FSWatcher | undefined;
    protected targetList: Target[];

    constructor(_uvprjFile: File, readonly ownsHeader: (path: string) => Promise<boolean>) {
        this._event = new event.EventEmitter();
        this.uVsionFileInfo = <uVisonInfo>{};
        this.targetList = [];
        this.vscodeDir = new File(_uvprjFile.dir + File.sep + '.vscode');
        this.vscodeDir.CreateDir();
        const logPath = this.vscodeDir.path + File.sep + 'keil-assistant.log';
        this.logStream = fs.createWriteStream(logPath, { flags: 'a+' });
        this.logger = new console.Console(this.logStream);
        this.uvprjFile = _uvprjFile;
        this.prjID = getMD5(process.platform === 'win32' ? _uvprjFile.path.toLowerCase() : _uvprjFile.path);
        this.label = _uvprjFile.noSuffixName;
        this.tooltip = _uvprjFile.path;
        this.logger.log('[info] Log at : ' + Time.GetInstance().GetTimeStamp() + '\r\n');
        this.watchProjectDirectory();
        const logLock = new File(node_path.join(this.vscodeDir.path, 'uv4.log.lock'));
        if (!logLock.IsFile()) { logLock.Write(''); }
        this.watchBuildLogDirectory();
    }

    on(event: 'dataChanged', listener: () => void): void;
    on(event: any, listener: () => void): void {
        this._event.on(event, listener);
    }

    private watchProjectDirectory() {
        if (this.closed) { return; }
        // Watching the parent directory survives an atomic replacement of the project file.
        const watcher = fs.watch(this.uvprjFile.dir, (_event, filename) => {
            this.watcherRestartAttempts = 0;
            if (!filename || filename.toString().toLowerCase() === this.uvprjFile.name.toLowerCase()) {
                this.scheduleReload();
            }
        });
        this.watcher = watcher;
        watcher.on('error', (error) => {
            if (this.watcher !== watcher) { return; }
            this.logger.log(`[Warn] Keil project watcher failed: ${error.message}`);
            watcher.close();
            this.watcher = undefined;
            this.scheduleWatcherRestart();
        });
    }

    private scheduleWatcherRestart() {
        if (this.closed || this.watcherRestartTimer || this.watcherRestartAttempts >= 5) { return; }
        this.watcherRestartAttempts++;
        this.watcherRestartTimer = setTimeout(() => {
            this.watcherRestartTimer = undefined;
            try { this.watchProjectDirectory(); }
            catch (error) {
                this.logger.log(`[Warn] Could not restart Keil project watcher: ${error.message}`);
                this.scheduleWatcherRestart();
            }
        }, 1000);
    }

    private watchBuildLogDirectory() {
        if (this.closed) { return; }
        const watcher = fs.watch(this.vscodeDir.path, (_event, filename) => {
            this.buildWatcherRestartAttempts = 0;
            if (!filename || filename.toString().toLowerCase() === 'uv4.log.lock') {
                this.scheduleSourceRefresh();
            }
        });
        this.buildLogWatcher = watcher;
        watcher.on('error', (error) => {
            if (this.buildLogWatcher !== watcher) { return; }
            this.logger.log(`[Warn] Keil build log watcher failed: ${error.message}`);
            watcher.close();
            this.buildLogWatcher = undefined;
            this.scheduleBuildWatcherRestart();
        });
    }

    private scheduleBuildWatcherRestart() {
        if (this.closed || this.buildWatcherRestartTimer || this.buildWatcherRestartAttempts >= 5) { return; }
        this.buildWatcherRestartAttempts++;
        this.buildWatcherRestartTimer = setTimeout(() => {
            this.buildWatcherRestartTimer = undefined;
            try { this.watchBuildLogDirectory(); }
            catch (error) {
                this.logger.log(`[Warn] Could not restart Keil build log watcher: ${error.message}`);
                this.scheduleBuildWatcherRestart();
            }
        }, 1000);
    }

    private scheduleSourceRefresh() {
        if (this.closed) { return; }
        if (this.sourceRefreshTimer) { clearTimeout(this.sourceRefreshTimer); }
        this.sourceRefreshTimer = setTimeout(() => {
            this.sourceRefreshTimer = undefined;
            this.targetList.filter((target) => target.hasLoadedSourceRefs())
                .forEach((target) => target.updateSourceRefs());
        }, 150);
    }

    private scheduleReload() {
        if (this.closed) { return; }
        if (this.reloadTimer) { clearTimeout(this.reloadTimer); }
        this.reloadTimer = setTimeout(() => {
            this.reloadTimer = undefined;
            this.reload().catch((error) =>
                vscode.window.showErrorMessage(`重新加载 Keil 工程失败：${error.message}`));
        }, 300);
    }

    private async onReload() {
        let lastError: Error | undefined;
        for (let attempt = 0; attempt < 4 && !this.closed; attempt++) {
            try {
                await this.load();
                this.notifyUpdateView();
                return;
            } catch (error) {
                if (this.closed) { return; }
                lastError = error;
                if (attempt < 3) {
                    await new Promise((resolve) => setTimeout(resolve, 500));
                }
            }
        }
        if (lastError) { throw lastError; }
    }

    async reload() {
        if (this.closed) { return; }
        if (this.reloadTimer) {
            clearTimeout(this.reloadTimer);
            this.reloadTimer = undefined;
        }
        if (this.reloadPromise) {
            this.reloadRequested = true;
            return this.reloadPromise;
        }
        const task = this.onReload();
        this.reloadPromise = task;
        try { await task; }
        finally {
            this.reloadPromise = undefined;
            if (this.reloadRequested && !this.closed) {
                this.reloadRequested = false;
                this.scheduleReload();
            }
        }
    }

    async load() {

        const parser = new xml2js.Parser({ explicitArray: false });
        const doc = await parser.parseStringPromise({ toString: () => { return this.uvprjFile.Read(); } });
        const targets = doc['Project']['Targets']['Target'];

        // init uVsion info
        this.uVsionFileInfo.schemaVersion = doc['Project']['SchemaVersion'];

        const nextTargets: Target[] = [];
        try {
            for (const target of Array.isArray(targets) ? targets : [targets]) {
                nextTargets.push(Target.getInstance(this, this.uVsionFileInfo, target));
            }
            for (const target of nextTargets) {
                await target.load();
                target.on('dataChanged', () => this.notifyUpdateView());
            }
        } catch (error) {
            nextTargets.forEach((target) => target.close());
            throw error;
        }
        if (this.closed) {
            nextTargets.forEach((target) => target.close());
            throw new Error('重新加载时 Keil 工程已关闭。');
        }
        this.updateCppProperties(nextTargets);
        const previousTargets = this.targetList;
        this.targetList = nextTargets;
        previousTargets.forEach((target) => target.close());
        this.getActiveTarget()?.updateSourceRefs(false);
    }

    notifyUpdateView() {
        this._event.emit('dataChanged');
    }

    private updateCppProperties(targets: Target[]) {
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(this.uvprjFile.path));
        const configDir = workspaceFolder ? workspaceFolder.uri.fsPath : this.uvprjFile.dir;
        const configPath = node_path.join(configDir, '.vscode', 'c_cpp_properties.json');
        try {
            updateCppConfigurationsFile(configPath, targets.map((target) => target.getCppConfiguration()));
            this.cppConfigReady = true;
        } catch (error) {
            this.cppConfigReady = false;
            this.logger.log(error);
            if (!KeilProject.warnedCppConfigs.has(configPath)) {
                KeilProject.warnedCppConfigs.add(configPath);
                vscode.window.showWarningMessage(`无法更新 ${configPath}。请检查 JSON 格式；原文件已保留。`);
            }
        }
    }

    updateBuildDiagnostics(log: string) {
        if (this.closed) { return; }
        const problems = parseKeilBuildDiagnostics(log, this.uvprjFile.dir);
        if (!this.buildDiagnostics && !problems.length) { return; }
        const collection = this.buildDiagnostics ||
            (this.buildDiagnostics = vscode.languages.createDiagnosticCollection(`keil-${this.prjID}`));
        const files = new Map<string, [vscode.Uri, vscode.Diagnostic[]]>();
        for (const problem of problems) {
            const key = normalizedFileKey(problem.file);
            let fileProblems = files.get(key);
            if (!fileProblems) {
                fileProblems = [vscode.Uri.file(problem.file), []];
                files.set(key, fileProblems);
            }
            const range = new vscode.Range(problem.line - 1, problem.column - 1, problem.line - 1, problem.column);
            const severity = problem.severity === 'warning' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error;
            const diagnostic = new vscode.Diagnostic(range, problem.message, severity);
            diagnostic.code = problem.code;
            diagnostic.source = 'Keil';
            fileProblems[1].push(diagnostic);
        }
        collection.clear();
        collection.set(Array.from(files.values()));
    }

    close() {
        if (this.closed) { return; }
        this.closed = true;
        if (this.reloadTimer) { clearTimeout(this.reloadTimer); }
        if (this.watcherRestartTimer) { clearTimeout(this.watcherRestartTimer); }
        if (this.buildWatcherRestartTimer) { clearTimeout(this.buildWatcherRestartTimer); }
        if (this.sourceRefreshTimer) { clearTimeout(this.sourceRefreshTimer); }
        this.watcher?.close();
        this.buildLogWatcher?.close();
        this.buildDiagnostics?.dispose();
        this.targetList.forEach((target) => target.close());
        this.logger.log('[info] project closed: ' + this.label);
        this.logStream.end();
    }

    toAbsolutePath(rePath: string): string {
        const path = rePath.replace(/[\\/]/g, File.sep);
        return node_path.resolve(this.uvprjFile.dir, path);
    }

    active() {
        this.icons = { light: 'ActiveApplication_16x', dark: 'ActiveApplication_16x' };
    }

    deactive() {
        this.icons = { light: 'DeactiveApplication_16x', dark: 'DeactiveApplication_16x' };
    }

    getTargetByName(name: string): Target | undefined {
        const index = this.targetList.findIndex((t) => { return t.targetName === name; });
        if (index !== -1) {
            return this.targetList[index];
        }
    }

    setActiveTarget(tName: string) {
        if (tName !== this.activeTargetName) {
            this.activeTargetName = tName;
            this.getActiveTarget()?.updateSourceRefs(false);
            this.notifyUpdateView(); // notify data changed
        }
    }

    getActiveTarget(): Target | undefined {

        if (this.activeTargetName) {
            const target = this.getTargetByName(this.activeTargetName);
            if (target) {
                return target;
            }
        }

        if (this.targetList.length > 0) {
            return this.targetList[0];
        }
    }

    getChildViews(): IView[] | undefined {

        if (this.activeTargetName) {
            const target = this.getTargetByName(this.activeTargetName);
            if (target) {
                return [target];
            }
        }

        if (this.targetList.length > 0) {
            return [this.targetList[0]];
        }

        return undefined;
    }

    getTargets(): Target[] {
        return this.targetList;
    }
}

abstract class Target implements IView {

    private static runningTasks: Map<string, string> = new Map();
    private static processOutput: vscode.OutputChannel | undefined;

    prjID: string;
    label: string;
    tooltip?: string | undefined;
    contextVal?: string | undefined = 'Target';
    icons?: { light: string; dark: string; } = {
        light: 'Class_16x',
        dark: 'Class_16x'
    };

    //-------------

    readonly targetName: string;

    protected _event: event.EventEmitter;
    readonly project: KeilProjectInfo;
    readonly cppConfigName: string;
    protected targetDOM: any;
    protected uvInfo: uVisonInfo;
    protected fGroups: FileGroup[];
    protected includes: Set<string>;
    protected defines: Set<string>;
    protected userDefines: Set<string>;

    private uv4LogFile: File;
    private sourceRefStamps = new Map<Source, { mtimeMs: number; ctimeMs: number; size: number }>();
    private sourceRefsLoaded = false;
    private closed = false;

    constructor(prjInfo: KeilProjectInfo, uvInfo: uVisonInfo, targetDOM: any) {
        this._event = new event.EventEmitter();
        this.project = prjInfo;
        this.targetDOM = targetDOM;
        this.uvInfo = uvInfo;
        this.prjID = prjInfo.prjID;
        this.targetName = targetDOM['TargetName'];
        this.label = this.targetName;
        this.tooltip = this.targetName;
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(prjInfo.uvprjFile.path));
        const projectPath = workspaceFolder ? node_path.relative(workspaceFolder.uri.fsPath, prjInfo.uvprjFile.path) : prjInfo.uvprjFile.name;
        this.cppConfigName = `${projectPath.replace(/\\/g, '/')}: ${this.targetName}`;
        this.includes = new Set();
        this.defines = new Set();
        this.userDefines = new Set();
        this.fGroups = [];
        this.uv4LogFile = new File(this.project.vscodeDir.path + File.sep + 'uv4.log');
    }

    on(event: 'dataChanged', listener: () => void): void;
    on(event: any, listener: () => void): void {
        this._event.on(event, listener);
    }

    static getInstance(prjInfo: KeilProjectInfo, uvInfo: uVisonInfo, targetDOM: any): Target {
        const options = targetDOM.TargetOption;
        if (options?.Target51 !== undefined ||
            (options?.TargetArmAds === undefined && prjInfo.uvprjFile.suffix.toLowerCase() === '.uvproj')) {
            return new C51Target(prjInfo, uvInfo, targetDOM);
        } else {
            return new ArmTarget(prjInfo, uvInfo, targetDOM);
        }
    }

    getCppConfiguration(): CppConfiguration {
        return {
            name: this.cppConfigName,
            includePath: Array.from(this.includes).concat(['${default}']),
            defines: Array.from(this.defines),
            intelliSenseMode: '${default}'
        };
    }

    getIncludePaths(): string[] {
        return Array.from(this.includes);
    }

    getUserDefines(): string[] {
        return Array.from(this.userDefines);
    }

    getDeviceName(): string | undefined {
        try {
            return readXmlText(this.targetDOM?.TargetOption?.TargetCommonOption?.Device).trim() || undefined;
        } catch (error) {
            return undefined;
        }
    }

    getOutputDirectory(): string | undefined {
        return this.getOutputFolder(this.targetDOM) || undefined;
    }

    getBuildLogPath(): string {
        return this.uv4LogFile.path;
    }

    getBuildLogStamp(): { mtimeMs: number; size: number } | undefined {
        return this.buildLogStamp();
    }

    hasMovedIncludePath(moves: readonly FileMove[]): boolean {
        return hasMovedKeilIncludePath(this.targetDOM, this.project.uvprjFile.dir, moves);
    }

    async load(): Promise<void> {

        // check target is valid
        const err = this.checkProject(this.targetDOM);
        if (err) { throw err; }

        const incListStr: string = this.getIncString(this.targetDOM) || '';
        const defineListStr: string = this.getDefineString(this.targetDOM) || '';
        const _groups: any = this.getGroups(this.targetDOM);
        const sysIncludes = this.getSystemIncludes(this.targetDOM);

        // set includes
        this.includes.clear();

        let incList = incListStr.split(';');
        if (sysIncludes) {
            incList = incList.concat(sysIncludes);
        }

        incList.forEach((path) => {
            const realPath = path.trim();
            if (realPath !== '') {
                this.includes.add(this.project.toAbsolutePath(realPath));
            }
        });

        // set defines
        this.defines.clear();
        this.userDefines.clear();

        // add user macros
        defineListStr.split(/,|\s+/).forEach((define) => {
            if (define.trim() !== '') {
                this.defines.add(define);
                this.userDefines.add(define);
            }
        });

        // add system macros
        this.getSysDefines(this.targetDOM).forEach((define) => {
            this.defines.add(define);
        });

        // set file groups
        this.fGroups = [];

        let groups: any[];
        if (Array.isArray(_groups)) {
            groups = _groups;
        } else {
            groups = [_groups];
        }

        for (const group of groups) {
            if (!group || !group['GroupName']) { continue; }

                let isGroupExcluded = false;
                let fileList: any[];

                if (group['GroupOption']) { // check group is excluded
                    const gOption = group['GroupOption']['CommonProperty'];
                    if (gOption && gOption['IncludeInBuild'] === '0') {
                        isGroupExcluded = true;
                    }
                }

                const nGrp = new FileGroup(this.prjID, group['GroupName'], isGroupExcluded, this.targetName);

                if (Array.isArray(group['Files'])) {
                    fileList = [];
                    for (const files of group['Files']) {
                        if (Array.isArray(files['File'])) {
                            fileList = fileList.concat(files['File']);
                        }
                        else if (files['File'] !== undefined) {
                            fileList.push(files['File']);
                        }
                    }
                } else if (group['Files']) {
                    if (Array.isArray(group['Files']['File'])) {
                        fileList = group['Files']['File'];
                    }
                    else if (group['Files']['File'] !== undefined) {
                        fileList = [group['Files']['File']];
                    } else {
                        fileList = [];
                    }
                } else {
                    fileList = [];
                }

                for (const file of fileList) {
                    const f = new File(this.project.toAbsolutePath(file['FilePath']));

                    let isFileExcluded = isGroupExcluded;
                    if (isFileExcluded === false && file['FileOption']) { // check file is enable
                        const fOption = file['FileOption']['CommonProperty'];
                        if (fOption && fOption['IncludeInBuild'] === '0') {
                            isFileExcluded = true;
                        }
                    }

                    const nFile = new Source(this.prjID, f, !isFileExcluded, this.targetName, nGrp.label);
                    this.includes.add(f.dir);
                    nGrp.sources.push(nFile);
                }

                this.fGroups.push(nGrp);
        }

    }

    private buildLogStamp(): { mtimeMs: number; size: number } | undefined {
        try {
            const stat = fs.statSync(this.uv4LogFile.path);
            return { mtimeMs: stat.mtimeMs, size: stat.size };
        } catch (error) { return undefined; }
    }

    hasRunningTask(): boolean {
        return Target.runningTasks.has(normalizedFileKey(this.uv4LogFile.path));
    }

    private newBuildLog(previous?: { mtimeMs: number; size: number }): string {
        const current = this.buildLogStamp();
        if (!current || (previous && current.mtimeMs === previous.mtimeMs && current.size === previous.size)) {
            return '';
        }
        try { return fs.readFileSync(this.uv4LogFile.path, 'utf8'); }
        catch (error) { return ''; }
    }

    private async repairMissingHeaderPaths(missing: string[]): Promise<number> {
        if (!this.project.isOpen) { return 0; }
        const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(this.project.uvprjFile.path));
        const sourcePaths = this.fGroups.reduce<string[]>((paths, group) =>
            paths.concat(group.sources.map((source) => source.file.path)), []);
        const roots = headerSearchRoots(this.project.uvprjFile.path, sourcePaths,
            folder && folder.uri.fsPath);
        let added = 0;
        for (const name of missing) {
            let found: HeaderSearchResult | undefined;
            let rootIndex = 0;
            for (; rootIndex < roots.length; rootIndex++) {
                found = await findHeaderCandidates(roots[rootIndex], name);
                if (!found.complete || found.candidates.length) { break; }
            }
            if (!found || !found.complete) {
                vscode.window.showWarningMessage(`查找 ${name} 时搜索范围过大或无法读取，请手动检查头文件目录。`);
                continue;
            }
            if (!found.candidates.length) {
                vscode.window.showWarningMessage(`没有在当前工程目录中找到 ${name}，请确认头文件已复制到工程中。`);
                continue;
            }
            let selected = found.candidates.length === 1 && rootIndex === 0 &&
                await this.project.ownsHeader(found.candidates[0].headerPath) ? found.candidates[0] : undefined;
            if (!selected) {
                const choice = await vscode.window.showQuickPick(found.candidates.map((candidate) => ({
                    label: node_path.relative(roots[rootIndex], candidate.headerPath),
                    description: candidate.headerPath,
                    candidate
                })), { placeHolder: `找到多个位置或工程外的 ${name}，请选择要使用的头文件` });
                selected = choice && choice.candidate;
            }
            if (!selected) { continue; }
            const checkOpen = () => {
                if (!this.project.isOpen) { throw new Error('所选 Keil 工程已关闭。'); }
            };
            const result = await addIncludeDirectoryToKeilProject(this.project.uvprjFile.path,
                this.targetName, selected.includeDirectory, checkOpen);
            if (result.status === 'created') { added++; }
            else {
                vscode.window.showWarningMessage(`${name} 所在目录已在 ${this.targetName} 的 Keil 搜索路径中，请检查文件名和编译目标。`);
            }
        }
        return added;
    }

    private async runTask(name: string, commands: string[], repairPasses?: number): Promise<boolean> {
        if (!this.project.isOpen) { return false; }

        const resManager = ResourceManager.getInstance();
        const builderPath = resManager.getBuilderExe();
        const uv4PathIndex = commands.indexOf('--uv4Path');
        const uv4Path = uv4PathIndex >= 0 ? commands[uv4PathIndex + 1] : undefined;
        if (!new File(builderPath).IsFile()) {
            vscode.window.showErrorMessage(`找不到 Keil Assistant 编译工具：${builderPath}`);
            return false;
        }
        if (!uv4Path || !new File(uv4Path).IsFile()) {
            vscode.window.showErrorMessage('找不到 Keil UV4.exe。请在 VS Code 设置中配置 KeilAssistant.MDK.Uv4Path 或 KeilAssistant.C51.Uv4Path。');
            return false;
        }

        const args = ['-o', this.uv4LogFile.path].concat(commands);
        // Targets in the same directory share uv4.log and may share build outputs.
        const taskKey = normalizedFileKey(this.uv4LogFile.path);
        const running = Target.runningTasks.get(taskKey);
        if (running) {
            vscode.window.showWarningMessage(`Keil 工程 ${this.project.uvprjFile.dir} 正在${running}，请等待完成后再${name}。`);
            return false;
        }
        Target.runningTasks.set(taskKey, name);
        const previousLog = this.buildLogStamp();
        let released = false;
        const release = () => {
            if (released) { return; }
            released = true;
            Target.runningTasks.delete(taskKey);
        };
        const finish = async (exitCode?: number): Promise<boolean> => {
            this.updateSourceRefs();
            const log = repairPasses === undefined ? '' : this.newBuildLog(previousLog);
            if (repairPasses !== undefined) { this.project.updateBuildDiagnostics(log); }
            // Uv4Caller maps Keil warnings (exit 1) to 0 and errors (exit 2+) to 1.
            if (exitCode !== 1 || !repairPasses) { release(); return exitCode === 0; }
            const missing = missingHeadersFromBuildLog(log);
            if (!missing.length) { release(); return false; }
            try {
                const added = await this.repairMissingHeaderPaths(missing);
                release();
                if (!added) { return false; }
                vscode.window.showInformationMessage(`已为 ${this.targetName} 补充 ${added} 个头文件搜索路径，正在重新编译。`);
                const fresh = (this.project as KeilProject).getTargetByName(this.targetName);
                return fresh && !fresh.closed ? fresh.runTask(name, commands, repairPasses - 1) : false;
            } catch (error) {
                release();
                vscode.window.showWarningMessage(`自动修复头文件搜索路径失败：${(<Error>error).message}`);
                return false;
            }
        };

        // use task
        if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
            let endSubscription: vscode.Disposable | undefined;
            let processSubscription: vscode.Disposable | undefined;
            let endTimer: NodeJS.Timeout | undefined;
            let settled = false;
            const disposeListeners = () => {
                endSubscription?.dispose();
                processSubscription?.dispose();
                if (endTimer) { clearTimeout(endTimer); }
            };
            const result = new Promise<boolean>((resolve) => {
                const complete = (exitCode?: number) => {
                    if (settled) { return; }
                    settled = true;
                    disposeListeners();
                    finish(exitCode).then(resolve, (error) => {
                        release();
                        vscode.window.showErrorMessage(`Keil ${name}结束处理失败：${(<Error>error).message}`);
                        resolve(false);
                    });
                };
                const failedToStart = (error: Error) => {
                    if (settled) { return; }
                    settled = true;
                    disposeListeners();
                    release();
                    vscode.window.showErrorMessage(`Keil ${name}启动失败：${error.message}`);
                    resolve(false);
                };
                try {
                    const workspaceFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(this.project.uvprjFile.path));
                    const runId = crypto.randomBytes(8).toString('hex');
                    const task = new vscode.Task({ type: 'keil-task', runId }, workspaceFolder || vscode.TaskScope.Global,
                        `${name}: ${this.project.uvprjFile.name} / ${this.targetName}`, 'Keil Assistant');
                    task.execution = new vscode.ProcessExecution(builderPath, args, { cwd: this.project.uvprjFile.dir });
                    task.isBackground = false;
                    task.presentationOptions = {
                        echo: false,
                        focus: false,
                        clear: true
                    };
                    processSubscription = vscode.tasks.onDidEndTaskProcess((event) => {
                        if (event.execution.task.definition.runId === runId) { complete(event.exitCode); }
                    });
                    endSubscription = vscode.tasks.onDidEndTask((event) => {
                        if (event.execution.task.definition.runId !== runId) { return; }
                        // A process end event normally supplies the exit code. If it does not,
                        // treat the task as unsuccessful rather than flashing an old image.
                        endTimer = setTimeout(() => complete(), 250);
                    });
                    vscode.tasks.executeTask(task).then(undefined, failedToStart);
                } catch (error) {
                    failedToStart(<Error>error);
                }
            });
            return result;

        } else {
            // VS Code cannot report completion of a command in an
            // interactive terminal, so use a process with a real exit event.
            return new Promise<boolean>((resolve) => {
                let settled = false;
                const complete = (code?: number) => {
                    if (settled) { return; }
                    settled = true;
                    finish(code).then(resolve, (error) => {
                        release();
                        vscode.window.showErrorMessage(`Keil ${name}结束处理失败：${(<Error>error).message}`);
                        resolve(false);
                    });
                };
                try {
                    const output = Target.processOutput ||
                        (Target.processOutput = vscode.window.createOutputChannel('Keil Assistant'));
                    output.appendLine(`${name}: ${this.project.uvprjFile.name} / ${this.targetName}`);
                    output.show(true);
                    const processHandle = child_process.spawn(builderPath, args, {
                        cwd: this.project.uvprjFile.dir,
                        windowsHide: true
                    });
                    processHandle.stdout?.on('data', (chunk) => output.append(chunk.toString()));
                    processHandle.stderr?.on('data', (chunk) => output.append(chunk.toString()));
                    processHandle.on('error', (error) => {
                        output.appendLine(`Keil ${name}启动失败：${error.message}`);
                        vscode.window.showErrorMessage(`Keil ${name}启动失败：${error.message}`);
                        complete();
                    });
                    processHandle.on('close', (code, signal) => {
                        output.appendLine(`Keil ${name}已结束，退出码 ${code === null ? '未知' : code}${signal ? `（信号 ${signal}）` : ''}。`);
                        complete(code === null ? undefined : code);
                    });
                } catch (error) {
                    Target.processOutput?.appendLine(`Keil ${name}启动失败：${(<Error>error).message}`);
                    vscode.window.showErrorMessage(`Keil ${name}启动失败：${(<Error>error).message}`);
                    complete();
                }
            });
        }
    }

    private async runBuildWithProgress(name: string, commands: string[]): Promise<boolean> {
        return vscode.window.withProgress({
            location: vscode.ProgressLocation.Window,
            title: `Keil ${name}：${this.targetName}`,
            cancellable: false
        }, async (progress) => {
            const startedAt = Date.now();
            let percent = 0;
            const report = (value: number, state: string) => {
                const filled = Math.round(value / 10);
                const bar = '▰'.repeat(filled) + '▱'.repeat(10 - filled);
                progress.report({ message: `${bar} ${name}进度 ${value}%：${state}` });
            };
            report(0, `正在${name}`);
            const timer = setInterval(() => {
                // Ease toward 95%; only a successful Keil exit may show 100%.
                const next = Math.min(95, Math.floor(95 * (1 - Math.exp(-(Date.now() - startedAt) / 15000))));
                if (next > percent) {
                    percent = next;
                    report(percent, `正在${name}`);
                }
            }, 300);
            try {
                const successful = await this.runTask(name, commands, 3);
                report(successful ? 100 : percent, successful ? `${name}完成` : `${name}失败`);
                vscode.window.setStatusBarMessage(
                    successful ? `$(check) Keil ${name}完成（100%）` :
                    `$(error) Keil ${name}失败（进度 ${percent}%），请查看任务输出`, 5000);
                return successful;
            } finally {
                clearInterval(timer);
            }
        });
    }

    build() {
        return this.runBuildWithProgress('编译', this.getBuildCommand());
    }

    rebuild() {
        return this.runBuildWithProgress('重新编译', this.getRebuildCommand());
    }

    async download(): Promise<boolean> {
        let finalStagePercent = 0;
        const stageBar = (percent: number) => {
            const filled = Math.round(percent / 10);
            return '▰'.repeat(filled) + '▱'.repeat(10 - filled);
        };
        const successful = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Window,
            title: `Keil 下载：${this.targetName}`,
            cancellable: false
        }, async (progress) => {
            progress.report({ increment: 0, message: `${stageBar(0)} 阶段 0%：正在通过 Keil 下载到设备` });
            const startedAt = Date.now();
            const previousLog = this.buildLogStamp();
            let lastStage = '';
            let failedInLog = false;
            const updateStage = () => {
                const stamp = this.buildLogStamp();
                if (!stamp || (previousLog && stamp.mtimeMs === previousLog.mtimeMs &&
                    stamp.size === previousLog.size)) { return; }
                try {
                    const descriptor = fs.openSync(this.uv4LogFile.path, 'r');
                    let log = '';
                    try {
                        const length = Math.min(stamp.size, 64 * 1024);
                        const bytes = Buffer.alloc(length);
                        fs.readSync(descriptor, bytes, 0, length, stamp.size - length);
                        log = bytes.toString('utf8');
                    } finally { fs.closeSync(descriptor); }
                    if (/Flash Download failed|(?:^|\n)\s*Error:/i.test(log)) {
                        failedInLog = true;
                        if (lastStage !== 'failed') {
                            lastStage = 'failed';
                            progress.report({ increment: 0,
                                message: `${stageBar(finalStagePercent)} 阶段 ${finalStagePercent}%：Keil 报告下载失败` });
                        }
                        return;
                    }
                    const stage = /Verify\s+(?:OK|Done)/i.test(log) ? { percent: 100, message: '校验完成' } :
                        /Programming\s+Done/i.test(log) ? { percent: 67, message: '写入完成，正在校验' } :
                        /Erase\s+Done/i.test(log) ? { percent: 33, message: '擦除完成，正在写入' } :
                        /Load\s+["']|Flash\s+Load/i.test(log) ? { percent: 0, message: '正在准备下载' } : undefined;
                    if (stage && stage.message !== lastStage && stage.percent >= finalStagePercent) {
                        lastStage = stage.message;
                        progress.report({ increment: stage.percent - finalStagePercent,
                            message: `${stageBar(stage.percent)} 阶段 ${stage.percent}%：${stage.message}` });
                        finalStagePercent = stage.percent;
                    }
                } catch (error) { /* The Keil log can be replaced while it is being written. */ }
            };
            const timer = setInterval(updateStage, 250);
            try {
                const taskSuccessful = await this.runTask('下载到设备', this.getDownloadCommand());
                updateStage();
                const successful = taskSuccessful && !failedInLog;
                if (successful) {
                    progress.report({ increment: 100 - finalStagePercent,
                        message: `${stageBar(100)} 阶段 100%：下载命令已完成` });
                    finalStagePercent = 100;
                } else {
                    progress.report({ increment: 0,
                        message: `${stageBar(finalStagePercent)} 阶段 ${finalStagePercent}%：下载失败，请查看任务输出` });
                }
                const remaining = Math.max(0, 1200 - (Date.now() - startedAt));
                if (remaining) {
                    await new Promise<void>((resolve) => setTimeout(resolve, remaining));
                }
                return successful;
            } finally {
                clearInterval(timer);
            }
        });
        vscode.window.setStatusBarMessage(successful ? '$(check) Keil 下载阶段 100%：已完成' :
            `$(error) Keil 下载失败（阶段 ${finalStagePercent}%）`, 5000);
        return successful;
    }

    hasLoadedSourceRefs(): boolean {
        return this.sourceRefsLoaded;
    }

    updateSourceRefs(notify: boolean = true, selectedGroup?: FileGroup) {
        if (this.closed) { return; }
        const rePath = this.getOutputFolder(this.targetDOM);
        if (rePath) {
            this.sourceRefsLoaded = true;
            let changed = false;
            const outPath = this.project.toAbsolutePath(rePath);
            (selectedGroup ? [selectedGroup] : this.fGroups).forEach((group) => {
                group.sources.forEach((source) => {
                    if (source.enable) { // if source not disabled
                        const refFile = File.fromArray([outPath, source.file.noSuffixName + '.d']);
                        let stat: fs.Stats | undefined;
                        try { stat = fs.statSync(refFile.path); }
                        catch (error) { /* The dependency file may not exist yet. */ }
                        if (!stat || !stat.isFile()) {
                            if (this.sourceRefStamps.delete(source)) {
                                source.children = undefined;
                                changed = true;
                            }
                            return;
                        }
                        const stamp = this.sourceRefStamps.get(source);
                        if (stamp && stamp.mtimeMs === stat.mtimeMs && stamp.ctimeMs === stat.ctimeMs &&
                            stamp.size === stat.size) { return; }
                        try {
                            const refFileList = this.parseRefLines(this.targetDOM, refFile.Read().split(/\r\n|\n/))
                                .map((dependency) => this.project.toAbsolutePath(dependency));
                            source.children = refFileList.map((refFilePath) => new Source(source.prjID, new File(refFilePath)));
                            this.sourceRefStamps.set(source, {
                                mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size
                            });
                            changed = true;
                        } catch (error) {
                            this.project.logger.log(`[Warn] Could not read ${refFile.path}: ${(<Error>error).message}`);
                        }
                    }
                });
            });
            if (notify && changed) { this._event.emit('dataChanged'); }
        }
    }

    close() {
        this.closed = true;
        this.sourceRefStamps.clear();
    }

    getChildViews(): IView[] | undefined {
        return this.fGroups;
    }

    getFileGroups(): FileGroup[] {
        return this.fGroups;
    }

    protected abstract checkProject(target: any): Error | undefined;

    protected abstract getIncString(target: any): string;
    protected abstract getDefineString(target: any): string;
    protected abstract getSysDefines(target: any): string[];
    protected abstract getGroups(target: any): any[];
    protected abstract getSystemIncludes(target: any): string[] | undefined;

    protected abstract getOutputFolder(target: any): string | undefined;
    protected abstract parseRefLines(target: any, lines: string[]): string[];
    abstract getToolchainName(): string;

    protected abstract getBuildCommand(): string[];
    protected abstract getRebuildCommand(): string[];
    protected abstract getDownloadCommand(): string[];
}

//===============================================

class C51Target extends Target {

    protected checkProject(target: any): Error | undefined {
        if (target['TargetOption']['Target51'] === undefined ||
            target['TargetOption']['Target51']['C51'] === undefined) {
            return new Error('该 .uvproj 文件不是有效的 Keil C51 工程。');
        }
    }

    protected parseRefLines(target: any, lines: string[]): string[] {
        return [];
    }

    getToolchainName(): string {
        return 'Keil C51';
    }

    protected getOutputFolder(target: any): string | undefined {
        return undefined;
    }

    protected getSysDefines(target: any): string[] {
        return [
            '__C51__',
            '__VSCODE_C51__',
            'reentrant=',
            'compact=',
            'small=',
            'large=',
            'data=',
            'idata=',
            'pdata=',
            'bdata=',
            'xdata=',
            'code=',
            'bit=char',
            'sbit=char',
            'sfr=char',
            'sfr16=int',
            'sfr32=int',
            'interrupt=',
            'using=',
            '_at_=',
            '_priority_=',
            '_task_='
        ];
    }

    protected getSystemIncludes(target: any): string[] | undefined {
        const exeFile = new File(ResourceManager.getInstance().getC51UV4Path());
        if (exeFile.IsFile()) {
            return [
                node_path.dirname(exeFile.dir) + File.sep + 'C51' + File.sep + 'INC'
            ];
        }
        return undefined;
    }

    protected getIncString(target: any): string {
        const target51 = target['TargetOption']['Target51']['C51'];
        const controls = target51['VariousControls'];
        return readXmlText(controls && controls['IncludePath']);
    }

    protected getDefineString(target: any): string {
        const target51 = target['TargetOption']['Target51']['C51'];
        const controls = target51['VariousControls'];
        return readXmlText(controls && controls['Define']);
    }

    protected getGroups(target: any): any[] {
        return (target['Groups'] && target['Groups']['Group']) || [];
    }

    protected getBuildCommand(): string[] {
        return [
            '--uv4Path', ResourceManager.getInstance().getC51UV4Path(),
            '--prjPath', this.project.uvprjFile.path,
            '--targetName', this.targetName,
            '-c', '${uv4Path} -b ${prjPath} -j0 -t ${targetName}'
        ];
    }

    protected getRebuildCommand(): string[] {
        return [
            '--uv4Path', ResourceManager.getInstance().getC51UV4Path(),
            '--prjPath', this.project.uvprjFile.path,
            '--targetName', this.targetName,
            '-c', '${uv4Path} -r ${prjPath} -j0 -t ${targetName}'
        ];
    }

    protected getDownloadCommand(): string[] {
        return [
            '--uv4Path', ResourceManager.getInstance().getC51UV4Path(),
            '--prjPath', this.project.uvprjFile.path,
            '--targetName', this.targetName,
            '-c', '${uv4Path} -f ${prjPath} -j0 -t ${targetName}'
        ];
    }
}

class MacroHandler {

    private regMatchers = {
        'normal_macro': /^#define (\w+) (.*)$/,
        'func_macro': /^#define (\w+\([^\)]*\)) (.*)$/
    };

    toExpression(macro: string): string | undefined {

        let mList = this.regMatchers['normal_macro'].exec(macro);
        if (mList && mList.length > 2) {
            return `${mList[1]}=${mList[2]}`;
        }

        mList = this.regMatchers['func_macro'].exec(macro);
        if (mList && mList.length > 2) {
            return `${mList[1]}=`;
        }
    }
}

class ArmTarget extends Target {

    private static readonly armccMacros: string[] = [
        '__CC_ARM',
        '__arm__',
        '__align(x)=',
        '__ALIGNOF__(x)=',
        '__alignof__(x)=',
        '__asm(x)=',
        '__forceinline=',
        '__restrict=',
        '__global_reg(n)=',
        '__inline=',
        '__int64=long long',
        '__INTADDR__(expr)=0',
        '__irq=',
        '__packed=',
        '__pure=',
        '__smc(n)=',
        '__svc(n)=',
        '__svc_indirect(n)=',
        '__svc_indirect_r7(n)=',
        '__value_in_regs=',
        '__weak=',
        '__writeonly=',
        '__declspec(x)=',
        '__attribute__(x)=',
        '__nonnull__(x)=',
        '__register=',

        '__breakpoint(x)=',
        '__cdp(x,y,z)=',
        '__clrex()=',
        '__clz(x)=0U',
        '__current_pc()=0U',
        '__current_sp()=0U',
        '__disable_fiq()=',
        '__disable_irq()=',
        '__dmb(x)=',
        '__dsb(x)=',
        '__enable_fiq()=',
        '__enable_irq()=',
        '__fabs(x)=0.0',
        '__fabsf(x)=0.0f',
        '__force_loads()=',
        '__force_stores()=',
        '__isb(x)=',
        '__ldrex(x)=0U',
        '__ldrexd(x)=0U',
        '__ldrt(x)=0U',
        '__memory_changed()=',
        '__nop()=',
        '__pld(...)=',
        '__pli(...)=',
        '__qadd(x,y)=0',
        '__qdbl(x)=0',
        '__qsub(x,y)=0',
        '__rbit(x)=0U',
        '__rev(x)=0U',
        '__return_address()=0U',
        '__ror(x,y)=0U',
        '__schedule_barrier()=',
        '__semihost(x,y)=0',
        '__sev()=',
        '__sqrt(x)=0.0',
        '__sqrtf(x)=0.0f',
        '__ssat(x,y)=0',
        '__strex(x,y)=0U',
        '__strexd(x,y)=0',
        '__strt(x,y)=',
        '__swp(x,y)=0U',
        '__usat(x,y)=0U',
        '__wfe()=',
        '__wfi()=',
        '__yield()=',
        '__vfp_status(x,y)=0'
    ];

    private static readonly armclangMacros: string[] = [
        '__alignof__(x)=',
        '__asm(x)=',
        '__asm__(x)=',
        '__forceinline=',
        '__restrict=',
        '__volatile__=',
        '__inline=',
        '__inline__=',
        '__declspec(x)=',
        '__attribute__(x)=',
        '__nonnull__(x)=',
        '__unaligned=',
        '__promise(x)=',
        '__irq=',
        '__swi=',
        '__weak=',
        '__register=',
        '__pure=',
        '__value_in_regs=',

        '__breakpoint(x)=',
        '__current_pc()=0U',
        '__current_sp()=0U',
        '__disable_fiq()=',
        '__disable_irq()=',
        '__enable_fiq()=',
        '__enable_irq()=',
        '__force_stores()=',
        '__memory_changed()=',
        '__schedule_barrier()=',
        '__semihost(x,y)=0',
        '__vfp_status(x,y)=0',

        '__builtin_arm_nop()=',
        '__builtin_arm_wfi()=',
        '__builtin_arm_wfe()=',
        '__builtin_arm_sev()=',
        '__builtin_arm_sevl()=',
        '__builtin_arm_yield()=',
        '__builtin_arm_isb(x)=',
        '__builtin_arm_dsb(x)=',
        '__builtin_arm_dmb(x)=',

        '__builtin_bswap32(x)=0U',
        '__builtin_bswap16(x)=0U',
        '__builtin_arm_rbit(x)=0U',

        '__builtin_clz(x)=0U',
        '__builtin_arm_ldrex(x)=0U',
        '__builtin_arm_strex(x,y)=0U',
        '__builtin_arm_clrex()=',
        '__builtin_arm_ssat(x,y)=0U',
        '__builtin_arm_usat(x,y)=0U',
        '__builtin_arm_ldaex(x)=0U',
        '__builtin_arm_stlex(x,y)=0U'
    ];

    private static armclangMacroCache = new Map<string, Promise<string[] | undefined>>();
    private static armclangFallback = ['__GNUC__=4', '__GNUC_MINOR__=2', '__GNUC_PATCHLEVEL__=1'];
    private compilerMacros = ArmTarget.armclangFallback;

    async load(): Promise<void> {
        if (this.targetDOM['uAC6'] === '1') {
            const options = this.targetDOM.TargetOption;
            const selectedCpu = readXmlText(options?.TargetArmAds?.ArmAdsMisc?.AdsCpuType);
            const deviceCpu = /CPUTYPE\s*\(\s*"([^"]+)"\s*\)/i.exec(readXmlText(options?.TargetCommonOption?.Cpu));
            const cpu = [selectedCpu, deviceCpu?.[1] || '']
                .map((value) => value.trim().replace(/^"(.*)"$/, '$1').toLowerCase())
                .find((value) => /^[a-z0-9][a-z0-9.+_-]*$/.test(value));
            if (cpu) {
                const args = ['--target=arm-arm-none-eabi', '-mcpu=' + cpu, '-E', '-dM', '-'];
                this.compilerMacros = await ArmTarget.compilerDefines(this.armclangPath(), args) || ArmTarget.armclangFallback;
            }
        }
        await super.load();
    }

    protected checkProject(): Error | undefined {
        return undefined;
    }

    protected getOutputFolder(target: any): string | undefined {
        try {
            return <string>target['TargetOption']['TargetCommonOption']['OutputDirectory'];
        } catch (error) {
            return undefined;
        }
    }

    private gnu_parseRefLines(lines: string[]): string[] {

        const resultList: Set<string> = new Set();

        for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
            let _line = lines[lineIndex];

            let line = _line[_line.length - 1] === '\\' ? _line.substring(0, _line.length - 1) : _line; // remove char '\'
            let subLines = line.trim().split(/(?<![\\:]) /);

            if (lineIndex === 0) // first line
            {
                for (let i = 1; i < subLines.length; i++) // skip first sub line
                {
                    resultList.add(subLines[i].trim().replace(/\\ /g, " "));
                }
            }
            else  // other lines, first char is whitespace
            {
                subLines.forEach((item) => {
                    resultList.add(item.trim().replace(/\\ /g, " "));
                });
            }
        }

        return Array.from(resultList);
    }

    private ac5_parseRefLines(lines: string[], startIndex: number = 1): string[] {

        const resultList: Set<string> = new Set<string>();

        for (let i = startIndex; i < lines.length; i++) {
            let sepIndex = lines[i].indexOf(": ");
            if (sepIndex > 0) {
                const line: string = lines[i].substring(sepIndex + 1).trim();
                resultList.add(line);
            }
        }

        return Array.from(resultList);
    }

    protected parseRefLines(target: any, lines: string[]): string[] {
        if (target['uAC6'] === '1') { // ARMClang
            return this.gnu_parseRefLines(lines);
        } else { // ARMCC
            return this.ac5_parseRefLines(lines);
        }
    }

    getToolchainName(): string {
        return this.targetDOM?.['uAC6'] === '1' ? 'Keil MDK (Arm Compiler 6)' : 'Keil MDK (Arm Compiler 5)';
    }

    private armclangPath(): string {
        return node_path.join(node_path.dirname(node_path.dirname(ResourceManager.getInstance().getArmUV4Path())),
            'ARM', 'ARMCLANG', 'bin', 'armclang.exe');
    }

    private static compilerDefines(path: string, args: string[]): Promise<string[] | undefined> {
        const key = JSON.stringify([normalizedFileKey(path), args]);
        const cached = ArmTarget.armclangMacroCache.get(key);
        if (cached) { return cached; }
        const request = ArmTarget.getArmClangMacroList(path, args).catch(() => undefined).then((macros) => {
            if (!macros) { ArmTarget.armclangMacroCache.delete(key); }
            return macros;
        });
        ArmTarget.armclangMacroCache.set(key, request);
        return request;
    }

    protected getSysDefines(target: any): string[] {
        if (target['uAC6'] === '1') { // ARMClang
            return ArmTarget.armclangMacros.concat(this.compilerMacros);
        } else { // ARMCC
            return ArmTarget.armccMacros;
        }
    }

    private static getArmClangMacroList(armClangPath: string, args: string[]): Promise<string[] | undefined> {
        if (!new File(armClangPath).IsFile()) { return Promise.resolve(undefined); }
        return new Promise((resolve) => {
            const child = child_process.execFile(armClangPath, args,
                { timeout: 5000, maxBuffer: 2 * 1024 * 1024 },
                (error, stdout) => {
                    if (error) { resolve(undefined); return; }
                    try {
                        const mHandler = new MacroHandler();
                        const macros = stdout.split(/\r\n|\n/)
                            .map((line) => mHandler.toExpression(line))
                            .filter((value): value is string => !!value);
                        resolve(macros.length ? macros : undefined);
                    } catch (error) { resolve(undefined); }
                });
            if (child.stdin) { child.stdin.end(); }
        });
    }

    protected getSystemIncludes(target: any): string[] | undefined {
        const exeFile = new File(ResourceManager.getInstance().getArmUV4Path());
        if (exeFile.IsFile()) {
            const toolName = target['uAC6'] === '1' ? 'ARMCLANG' : 'ARMCC';
            const incDir = new File(`${node_path.dirname(exeFile.dir)}${File.sep}ARM${File.sep}${toolName}${File.sep}include`);
            if (incDir.IsDir()) {
                return [incDir.path].concat(
                    incDir.GetList(File.EMPTY_FILTER).map((dir) => { return dir.path; }));
            }
            return [incDir.path];
        }
        return undefined;
    }

    protected getIncString(target: any): string {
        const dat = target['TargetOption']['TargetArmAds']['Cads'];
        const controls = dat['VariousControls'];
        return readXmlText(controls && controls['IncludePath']);
    }

    protected getDefineString(target: any): string {
        const dat = target['TargetOption']['TargetArmAds']['Cads'];
        const controls = dat['VariousControls'];
        return readXmlText(controls && controls['Define']);
    }

    protected getGroups(target: any): any[] {
        return (target['Groups'] && target['Groups']['Group']) || [];
    }

    protected getBuildCommand(): string[] {
        return [
            '--uv4Path', ResourceManager.getInstance().getArmUV4Path(),
            '--prjPath', this.project.uvprjFile.path,
            '--targetName', this.targetName,
            '-c', '${uv4Path} -b ${prjPath} -j0 -t ${targetName}'
        ];
    }

    protected getRebuildCommand(): string[] {
        return [
            '--uv4Path', ResourceManager.getInstance().getArmUV4Path(),
            '--prjPath', this.project.uvprjFile.path,
            '--targetName', this.targetName,
            '-c', '${uv4Path} -r ${prjPath} -j0 -t ${targetName}'
        ];
    }

    protected getDownloadCommand(): string[] {
        return [
            '--uv4Path', ResourceManager.getInstance().getArmUV4Path(),
            '--prjPath', this.project.uvprjFile.path,
            '--targetName', this.targetName,
            '-c', '${uv4Path} -f ${prjPath} -j0 -t ${targetName}'
        ];
    }
}

//================================================

interface AutoAddDestination {
    project: KeilProject;
    target: Target;
    group: FileGroup;
    createGroup?: boolean;
}

interface AutoAddDirectoryMapping {
    projectPath: string;
    targetName: string;
    groupName: string;
}

interface QueuedAutoAdd {
    path: string;
    cancelled: boolean;
    origin: 'save' | 'watcher' | 'sync';
    projectId?: string;
    result?: Promise<boolean>;
}

interface ImportScan {
    paths: Set<string>;
    jobs: Promise<QueuedAutoAdd[] | undefined>;
}

const externalImportDelay = 750;

class AutoAddSourceChanged extends Error {}

class ProjectExplorer implements vscode.TreeDataProvider<IView> {

    private ItemClickCommand: string = 'Item.Click';
    private readonly savedProjectsKey = 'KeilAssistant.SelectedProjects';
    private readonly discoveryPromptedKey = 'KeilAssistant.DiscoveryPrompted';
    private readonly autoAddMappingsKey = 'KeilAssistant.AutoAdd.DirectoryMappings';
    private readonly pendingLauncherKey = 'KeilAssistant.PendingLauncherProject';
    private readonly context: vscode.ExtensionContext;
    private readonly pendingCreatedFiles = new Set<string>();
    private readonly queuedAutoAdds = new Set<QueuedAutoAdd>();
    private readonly discoveredProjects = new Set<string>();
    private readonly openingProjects = new Map<string, Promise<KeilProject>>();
    private readonly handlingLaunchers = new Set<string>();
    private externalBatch?: ImportScan;
    private readonly pendingScans = new Set<ImportScan>();
    private readonly renamingSources = new Set<string>();
    private readonly watcherRenameDestinations = new Map<string, NodeJS.Timeout>();
    private readonly autoAddQueues = new Map<string, Promise<void>>();
    private autoAddPicker: Promise<void> = Promise.resolve();
    private readonly projectEditQueues = new Map<string, Promise<boolean>>();

    onDidChangeTreeData: vscode.Event<IView | undefined>;
    private viewEvent: vscode.EventEmitter<IView | undefined>;

    private prjList: Map<string, KeilProject>;
    private currentActiveProject: KeilProject | undefined;
    private readonly cppSync = new CppConfigurationSync();
    private lastCppTarget?: Target;
    private readonly onDownloadToolChanged?: () => void;

    constructor(context: vscode.ExtensionContext, onDownloadToolChanged?: () => void) {
        this.context = context;
        this.onDownloadToolChanged = onDownloadToolChanged;
        this.prjList = new Map();
        this.viewEvent = new vscode.EventEmitter();
        this.onDidChangeTreeData = this.viewEvent.event;
        context.subscriptions.push(this.cppSync,
            vscode.window.onDidChangeActiveTextEditor(() => this.cppSync.editorChanged()),
            vscode.workspace.onDidChangeConfiguration((event) => {
                if (event.affectsConfiguration('KeilAssistant.Project.AutoSelectCppConfiguration')) {
                    this.syncCppConfiguration(true);
                }
            }));
        context.subscriptions.push(vscode.window.registerTreeDataProvider('project', this));
        context.subscriptions.push(vscode.commands.registerCommand(this.ItemClickCommand, (item) => this.onItemClick(item)));
    }

    private autoAddEnabled(uri: vscode.Uri): boolean {
        return vscode.workspace.getConfiguration('KeilAssistant', uri)
            .get<boolean>('Project.AutoAddNewFiles', true);
    }

    trackCreatedFiles(files: readonly vscode.Uri[]) {
        for (const uri of files) {
            if (uri.scheme === 'file' && isAutoAddSource(uri.fsPath) && this.autoAddEnabled(uri)) {
                this.pendingCreatedFiles.add(normalizedFileKey(uri.fsPath));
            }
        }
    }

    async trackRenamedFiles(files: ReadonlyArray<{ oldUri: vscode.Uri; newUri: vscode.Uri }>, initialLoad: Promise<void>) {
        const moves: FileMove[] = [];
        for (const file of files) {
            if (file.oldUri.scheme !== 'file') { continue; }
            if (file.newUri.scheme === 'file') {
                moves.push({ oldPath: file.oldUri.fsPath, newPath: file.newUri.fsPath });
                // Windows can report the destination of a VS Code rename as a create.
                // Suppress that watcher event without suppressing new files copied into the directory.
                const destination = normalizedFileKey(file.newUri.fsPath);
                const previous = this.watcherRenameDestinations.get(destination);
                if (previous) { clearTimeout(previous); }
                this.watcherRenameDestinations.set(destination,
                    setTimeout(() => this.watcherRenameDestinations.delete(destination), externalImportDelay * 3).unref());
            }
            const oldPath = normalizedFileKey(file.oldUri.fsPath);
            const newPath = file.newUri.scheme === 'file' ? normalizedFileKey(file.newUri.fsPath) : undefined;
            for (const pending of Array.from(this.pendingCreatedFiles)) {
                if (pending !== oldPath && !pending.startsWith(oldPath + node_path.sep)) { continue; }
                this.pendingCreatedFiles.delete(pending);
                if (newPath) {
                    const renamed = newPath + pending.slice(oldPath.length);
                    if (isAutoAddSource(renamed)) { this.pendingCreatedFiles.add(renamed); }
                }
            }
            for (const queued of this.queuedAutoAdds) {
                const queuedPath = normalizedFileKey(queued.path);
                if (queuedPath !== oldPath && !queuedPath.startsWith(oldPath + node_path.sep)) { continue; }
                if (!newPath) { queued.cancelled = true; continue; }
                const renamed = node_path.join(file.newUri.fsPath, node_path.relative(file.oldUri.fsPath, queued.path));
                if (isAutoAddSource(renamed)) { queued.path = renamed; }
                else { queued.cancelled = true; }
            }
        }
        if (!moves.length) { return; }
        await initialLoad;
        for (const path of Array.from(this.discoveredProjects)) {
            const moved = renamedPath(path, moves);
            if (!moved) { continue; }
            this.discoveredProjects.delete(path);
            if (/\.uvprojx?$/i.test(moved)) { this.discoveredProjects.add(normalizedFileKey(moved)); }
        }
        for (const move of moves) {
            if (/\.uvprojx?$/i.test(move.newPath) && new File(move.newPath).IsFile()) {
                this.discoveredProjects.add(normalizedFileKey(move.newPath));
            }
        }
        await Promise.all(Array.from(this.prjList.values(), async (project) => {
            const destinations: string[] = [];
            let affected = this.projectEditQueues.has(project.prjID);
            for (const target of project.getTargets()) {
                for (const group of target.getFileGroups()) {
                    for (const source of group.sources) {
                        const moved = renamedPath(source.file.path, moves);
                        if (moved) { destinations.push(normalizedFileKey(moved)); }
                    }
                }
                affected = affected || target.hasMovedIncludePath(moves);
            }
            if (!destinations.length && !affected) { return; }
            destinations.forEach((path) => this.renamingSources.add(path));
            try {
                await this.serializeProjectEdit(project, async () => {
                    const check = () => {
                        if (this.prjList.get(project.prjID) !== project) { throw new Error('所选 Keil 工程已关闭。'); }
                    };
                    if (await renameKeilFileReferences(project.uvprjFile.path, moves, check)) { await project.reload(); }
                });
            } catch (error) {
                vscode.window.showErrorMessage('更新 ' + project.label + ' 的重命名引用失败：' + (<Error>error).message);
            } finally {
                destinations.forEach((path) => this.renamingSources.delete(path));
            }
        }));
    }

    trackDeletedFiles(files: readonly vscode.Uri[]) {
        for (const uri of files) {
            if (uri.scheme !== 'file') { continue; }
            const deletedPath = normalizedFileKey(uri.fsPath);
            for (const pending of Array.from(this.pendingCreatedFiles)) {
                if (pending === deletedPath || pending.startsWith(deletedPath + node_path.sep)) {
                    this.pendingCreatedFiles.delete(pending);
                }
            }
            for (const queued of this.queuedAutoAdds) {
                if (isPathAtOrUnder(queued.path, deletedPath)) { queued.cancelled = true; }
            }
        }
    }

    async autoAddSavedFile(document: vscode.TextDocument, initialLoad: Promise<void>): Promise<void> {
        if (document.uri.scheme !== 'file') { return; }
        const sourcePath = document.uri.fsPath;
        const key = normalizedFileKey(sourcePath);
        if (!this.pendingCreatedFiles.has(key) || document.isDirty) { return; }
        this.pendingCreatedFiles.delete(key);
        if (!this.autoAddEnabled(document.uri)) { return; }
        await this.queueAutoAdd(sourcePath, initialLoad, 'save')?.result;
    }

    async autoAddExternalFile(uri: vscode.Uri, initialLoad: Promise<void>): Promise<void> {
        if (uri.scheme !== 'file' || !this.autoAddEnabled(uri)) { return; }
        if (this.watcherRenameDestinations.has(normalizedFileKey(uri.fsPath))) { return; }
        const workspace = vscode.workspace.getWorkspaceFolder(uri);
        if (!workspace) { return; }
        if (ignoredImportPath(uri.fsPath, workspace)) { return; }
        if (!isAutoAddSource(uri.fsPath) && !/\.uvprojx?$/i.test(uri.fsPath)) {
            try {
                if (!fs.lstatSync(uri.fsPath).isDirectory()) { return; }
            } catch (error) {
                // A watcher event can outlive a temporary file or a moved directory.
                return;
            }
        }
        if (!this.externalBatch) {
            // Merge directory and descendant events from one copy. Give VS Code's own
            // create event time to mark files which must wait for their first save.
            const paths = new Set<string>();
            const jobs = new Promise<void>((resolve) => setTimeout(resolve, externalImportDelay)).then(async () => {
                this.externalBatch = undefined;
                const newPaths = Array.from(paths).filter((path) =>
                    !this.watcherRenameDestinations.has(normalizedFileKey(path)));
                await initialLoad;
                if (!this.prjList.size || !newPaths.length) { return []; }
                const files = await this.collectImportFiles(newPaths);
                return files?.filter((path) => this.autoAddEnabled(vscode.Uri.file(path)) && !this.isReferencedSource(path))
                    .map((path) => this.queueAutoAdd(path, initialLoad, 'watcher')).filter((job): job is QueuedAutoAdd => !!job);
            }).catch((error) => { vscode.window.showWarningMessage('读取新增文件失败：' + error.message); return undefined; });
            const scan = { paths, jobs };
            this.externalBatch = scan;
            this.pendingScans.add(scan);
            jobs.then(() => this.pendingScans.delete(scan));
        }
        const scan = this.externalBatch;
        scan.paths.add(uri.fsPath);
        const jobs = await scan.jobs;
        if (jobs) { await Promise.all(jobs.map((job) => job.result)); }
    }

    private isReferencedSource(path: string): boolean {
        const key = normalizedFileKey(path);
        if (this.renamingSources.has(key)) { return true; }
        const mapping = this.getAutoAddMappings()[normalizedFileKey(node_path.dirname(path))];
        return Array.from(this.prjList.values()).some((project) =>
            (!mapping || normalizedFileKey(mapping.projectPath) === normalizedFileKey(project.uvprjFile.path)) &&
            project.getTargets().some((target) => (!mapping || target.targetName === mapping.targetName) && target.getFileGroups().some((group) =>
                group.sources.some((source) => normalizedFileKey(source.file.path) === key))));
    }

    private importMayAffect(project: KeilProject, path: string, directoryScan = false): boolean {
        const directory = directoryScan ? path : node_path.dirname(path);
        const projectKey = normalizedFileKey(project.uvprjFile.path);
        const mappings = this.getAutoAddMappings();
        if (directoryScan && (isPathAtOrUnder(projectKey, directory) || Object.keys(mappings).some((dir) =>
            isPathAtOrUnder(dir, directory) && normalizedFileKey(mappings[dir].projectPath) === projectKey))) { return true; }
        const mapped = mappings[normalizedFileKey(directory)];
        if (mapped) { return normalizedFileKey(mapped.projectPath) === projectKey; }
        const nearest = this.nearestProjects(directory);
        if (nearest.length) { return nearest.includes(projectKey); }
        const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(path));
        return folder ? isPathAtOrUnder(projectKey, folder.uri.fsPath) : isPathAtOrUnder(path, project.uvprjFile.dir);
    }

    async saveBuildInputs(target: Target, action: string): Promise<boolean> {
        const project = this.prjList.get(target.prjID);
        if (!project) { return false; }
        const relevant = (job: QueuedAutoAdd) => job.projectId ? job.projectId === project.prjID :
            this.importMayAffect(project, job.path);
        const waitForJobs = async (jobs: QueuedAutoAdd[]) => {
            const results = await Promise.all(jobs.map(async (job) =>
                await job.result || (!!job.projectId && job.projectId !== project.prjID)));
            return results.every(Boolean);
        };
        const collect = () => {
            const pending: Promise<boolean>[] = [];
            const jobs = Array.from(this.queuedAutoAdds).filter(relevant);
            if (jobs.length) { pending.push(waitForJobs(jobs)); }
            for (const scan of this.pendingScans) {
                if (Array.from(scan.paths).some((path) => this.importMayAffect(project, path, new File(path).IsDir()))) {
                    pending.push(scan.jobs.then((found) => found ? waitForJobs(found.filter(relevant)) : false));
                }
            }
            const edit = this.projectEditQueues.get(project.prjID);
            if (edit) { pending.push(edit); }
            return pending;
        };
        const pendingBeforeSave = collect();
        if (!await vscode.workspace.saveAll()) {
            vscode.window.showWarningMessage(`文件未保存，已取消 Keil ${action}。`);
            return false;
        }
        // A first save can start an import or a group picker while saveAll is resolving.
        let pending = pendingBeforeSave.concat(collect());
        while (pending.length) {
            if ((await Promise.all(pending)).some((ok) => !ok)) {
                vscode.window.showWarningMessage(`工程文件更新失败，已取消 Keil ${action}。`);
                return false;
            }
            if (this.prjList.get(project.prjID) !== project) { return false; }
            pending = collect();
        }
        return this.prjList.get(project.prjID) === project;
    }

    private async collectImportFiles(paths: string[]): Promise<string[] | undefined> {
        const files: string[] = [];
        const visited = new Set<string>();
        const stack = paths.slice();
        while (stack.length) {
            const path = stack.pop()!;
            const key = normalizedFileKey(path);
            if (visited.has(key)) { continue; }
            visited.add(key);
            try {
                const stat = await fs.promises.lstat(path);
                if (stat.isDirectory() && !stat.isSymbolicLink()) {
                    const entries = await fs.promises.readdir(path, { withFileTypes: true });
                    for (const entry of entries) {
                        if ((entry.isDirectory() && !ignoredImportDirectories.has(entry.name.toLowerCase())) ||
                            (entry.isFile() && (isAutoAddSource(entry.name) || /\.uvprojx?$/i.test(entry.name)))) {
                            stack.push(node_path.join(path, entry.name));
                        }
                    }
                } else if (stat.isFile() && isAutoAddSource(path)) {
                    files.push(path);
                    if (files.length > 1000) {
                        vscode.window.showWarningMessage('待导入的 .c 文件超过 1000 个，请选择更小的文件夹进行补录。');
                        return undefined;
                    }
                } else if (stat.isFile() && /\.uvprojx?$/i.test(path)) {
                    this.discoveredProjects.add(key);
                }
            } catch (error) {
                if ((<NodeJS.ErrnoException>error).code !== 'ENOENT') {
                    vscode.window.showWarningMessage('无法读取 ' + path + '：' + (<Error>error).message);
                }
            }
        }
        return files.sort();
    }

    async syncExistingFolder(uri: vscode.Uri | undefined, initialLoad: Promise<void>): Promise<void> {
        await initialLoad;
        if (!this.prjList.size) {
            vscode.window.showWarningMessage('请先打开 Keil 工程，再扫描文件夹。');
            return;
        }
        const selected = uri?.scheme === 'file' ? uri : (await vscode.window.showOpenDialog({
            canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
            openLabel: '选择要同步到 Keil 工程的文件夹'
        }))?.[0];
        if (!selected) { return; }
        const folderPath = new File(selected.fsPath).IsFile() ? node_path.dirname(selected.fsPath) : selected.fsPath;
        const workspace = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(folderPath));
        if (!workspace || !new File(folderPath).IsDir()) {
            vscode.window.showWarningMessage('请选择当前 VS Code 工作区中的文件夹。');
            return;
        }
        if (ignoredImportPath(folderPath, workspace)) {
            vscode.window.showInformationMessage('所选文件夹属于已排除的构建或工具目录。');
            return;
        }
        const files = await this.collectImportFiles([folderPath]);
        if (!files) { return; }
        if (!files.length) {
            vscode.window.showInformationMessage('所选文件夹中没有可加入 Keil 工程的文件。');
            return;
        }
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Window, title: '同步文件夹到 Keil 工程', cancellable: false
        }, async (progress) => {
            let completed = 0;
            await Promise.all(files.map(async (path) => {
                await this.queueAutoAdd(path, initialLoad, 'sync')?.result;
                progress.report({ message: ++completed + '/' + files.length });
            }));
        });
        vscode.window.showInformationMessage(`已检查 ${files.length} 个文件，请在 Keil 工程树查看结果。`);
    }

    private queueAutoAdd(sourcePath: string, initialLoad: Promise<void>, origin: QueuedAutoAdd['origin']): QueuedAutoAdd | undefined {
        const key = normalizedFileKey(sourcePath);
        if (origin !== 'save') {
            const queued = Array.from(this.queuedAutoAdds).find((item) => !item.cancelled && normalizedFileKey(item.path) === key);
            if (queued) { return queued; }
            if (this.pendingCreatedFiles.has(key)) { return undefined; }
        }
        const queued: QueuedAutoAdd = { path: sourcePath, cancelled: false, origin };
        this.queuedAutoAdds.add(queued);
        const directory = node_path.dirname(sourcePath);
        const mapped = this.getAutoAddMappings()[normalizedFileKey(directory)];
        const owners = this.nearestProjects(directory);
        const queueKey = mapped ? normalizedFileKey(mapped.projectPath) :
            owners.length === 1 ? owners[0] : normalizedFileKey(directory);
        const previous = this.autoAddQueues.get(queueKey) || Promise.resolve();
        const task = previous.then(async () => {
            try {
                await initialLoad;
                if (!queued.cancelled) { await this.addNewSavedFile(queued); }
            } finally {
                this.queuedAutoAdds.delete(queued);
            }
        });
        queued.result = task.then(() => true, (error) => {
            vscode.window.showErrorMessage(`无法自动将 ${node_path.basename(queued.path)} 加入 Keil 工程：${(<Error>error).message}`);
            return false;
        });
        const tail = queued.result.then(() => {
            if (this.autoAddQueues.get(queueKey) === tail) { this.autoAddQueues.delete(queueKey); }
        });
        this.autoAddQueues.set(queueKey, tail);
        return queued;
    }

    private getAutoAddMappings(): Record<string, AutoAddDirectoryMapping> {
        const stored = this.context.workspaceState.get<Record<string, AutoAddDirectoryMapping>>(this.autoAddMappingsKey, {});
        return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
    }

    async forgetAutoAddFolder() {
        const mappings = this.getAutoAddMappings();
        const folders = Object.keys(mappings).sort();
        if (!folders.length) {
            vscode.window.showInformationMessage('还没有保存过自动添加文件夹的分组记录。');
            return;
        }
        const selected = await vscode.window.showQuickPick(folders.map((folder) => ({
            label: folder,
            description: `${mappings[folder].projectPath} / ${mappings[folder].targetName} / ${mappings[folder].groupName}`
        })), { placeHolder: '选择要清除分组记录的文件夹' });
        if (!selected) { return; }
        const updated = { ...mappings };
        delete updated[selected.label];
        await this.context.workspaceState.update(this.autoAddMappingsKey, updated);
        vscode.window.showInformationMessage(`已清除 ${selected.label} 的自动添加分组记录。`);
    }

    private nearestProjects(directory: string): string[] {
        const workspace = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(directory));
        const boundary = workspace?.uri.fsPath || node_path.parse(node_path.resolve(directory)).root;
        const projects = Array.from(this.discoveredProjects)
            .filter((path) => isPathAtOrUnder(path, boundary) && fs.existsSync(path));
        let parent = normalizedFileKey(directory);
        while (isPathAtOrUnder(parent, boundary)) {
            const nearest = projects.filter((project) => isPathAtOrUnder(project, parent));
            if (nearest.length || parent === node_path.dirname(parent)) { return nearest; }
            parent = node_path.dirname(parent);
        }
        return [];
    }

    private autoAddChoices(sourcePath: string) {
        const folderPath = node_path.dirname(sourcePath);
        const directory = normalizedFileKey(folderPath);
        const sourceWorkspace = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(sourcePath));
        const isBuildInput = getKeilFileType(sourcePath) !== '5';
        const exact: AutoAddDestination[] = [];
        const related: AutoAddDestination[] = [];
        const owned: AutoAddDestination[] = [];
        const empty: AutoAddDestination[] = [];
        // A sibling project also defines an ownership boundary when the user left
        // it closed. Walk up from the new source until a project file is in that tree.
        const nearest = this.nearestProjects(node_path.dirname(sourcePath));
        for (const project of this.prjList.values()) {
            const projectWorkspace = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(project.uvprjFile.path));
            const sameWorkspace = !!sourceWorkspace && !!projectWorkspace &&
                normalizedFileKey(sourceWorkspace.uri.fsPath) === normalizedFileKey(projectWorkspace.uri.fsPath);
            const insideProjectDirectory = isPathAtOrUnder(sourcePath, project.uvprjFile.dir);
            const eligible = !nearest.length || nearest.includes(normalizedFileKey(project.uvprjFile.path));
            for (const target of project.getTargets()) {
                const groups = target.getFileGroups();
                const sourcePaths = groups.reduce<string[]>((all, group) =>
                    all.concat(group.sources.map((source) => source.file.path)), []);
                const [sourceRoot] = headerSearchRoots(project.uvprjFile.path, sourcePaths, projectWorkspace?.uri.fsPath);
                const uniqueProject = nearest.length === 1 && nearest[0] === normalizedFileKey(project.uvprjFile.path);
                const inProjectTree = uniqueProject && isPathAtOrUnder(sourcePath, sourceRoot);
                const inIncludeDirectory = target.getCppConfiguration().includePath.some((includePath) =>
                    includePath !== '${default}' && normalizedFileKey(includePath) === directory);
                if (!groups.length && (uniqueProject || (eligible && insideProjectDirectory && !sourceWorkspace))) {
                    const groupName = node_path.basename(folderPath) || 'Source Group 1';
                    const group = new FileGroup(project.prjID, groupName, false, target.targetName);
                    empty.push({ project, target, group, createGroup: true });
                }
                for (const group of groups) {
                    if (isBuildInput && group.excludedFromBuild) { continue; }
                    const sameSourceDirectory = group.sources.some((source) =>
                        normalizedFileKey(source.file.dir) === directory);
                    const choice = { project, target, group };
                    if (eligible && sameSourceDirectory) { exact.push(choice); }
                    const namedDirectory = group.label.toLowerCase() === node_path.basename(directory).toLowerCase();
                    if (eligible && (sameSourceDirectory || inProjectTree || (uniqueProject && (inIncludeDirectory || namedDirectory)) ||
                        (insideProjectDirectory && !sourceWorkspace))) { owned.push(choice); }
                    if (sameWorkspace || insideProjectDirectory || inIncludeDirectory || sameSourceDirectory) {
                        related.push(choice);
                    }
                }
            }
        }
        return { exact, related, owned, empty, nearest };
    }

    private async chooseAutoAddDestination(sourcePath: string,
        queued: QueuedAutoAdd): Promise<AutoAddDestination | undefined> {
        const directory = normalizedFileKey(node_path.dirname(sourcePath));
        const { exact, related, owned, empty, nearest: nearestProjects } = this.autoAddChoices(sourcePath);
        const mappings = this.getAutoAddMappings();
        const mapping = mappings[directory];
        if (!related.length && !empty.length && !mapping) { return undefined; }
        if (mapping) {
            const remembered = related.find((choice) =>
                normalizedFileKey(choice.project.uvprjFile.path) === normalizedFileKey(mapping.projectPath) &&
                choice.target.targetName === mapping.targetName && choice.group.label === mapping.groupName);
            if (remembered) { return remembered; }
            vscode.window.showWarningMessage(`已跳过自动添加 ${node_path.basename(sourcePath)}：` +
                `原先记录的分组不可用。请打开 ${mapping.projectPath}，或运行“清除自动添加的文件夹分组记录”。`);
            return undefined;
        }
        const local = related.filter((choice) => nearestProjects.includes(normalizedFileKey(choice.project.uvprjFile.path)));
        if (nearestProjects.length && !local.length && !empty.length && queued.origin !== 'sync') { return undefined; }
        // A Keil group can contain files from several physical subfolders. If an
        // existing group's name matches a parent folder, use it before an exact
        // match from an accidentally created leaf group.
        const workspace = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(sourcePath));
        const parentMatches: Array<{ choice: AutoAddDestination; distance: number }> = [];
        for (const choice of owned) {
            let parent = node_path.dirname(directory);
            let distance = 1;
            while (parent !== node_path.dirname(parent) && (!workspace ||
                isPathAtOrUnder(parent, workspace.uri.fsPath))) {
                if (node_path.basename(parent).toLowerCase() === choice.group.label.toLowerCase() &&
                    (choice.group.sources.length > 0 || owned.includes(choice)) &&
                    choice.group.sources.every((source) =>
                        isPathAtOrUnder(source.file.path, parent))) {
                    parentMatches.push({ choice, distance });
                    break;
                }
                parent = node_path.dirname(parent);
                distance++;
            }
        }
        const nearest = parentMatches.length ? Math.min(...parentMatches.map((match) => match.distance)) : 0;
        const parentChoices = parentMatches.filter((match) => match.distance === nearest)
            .map((match) => match.choice);
        const choices = parentChoices.length ? parentChoices : exact.length ? exact : owned.length ? owned :
            local.length ? local : empty.length ? empty : related;
        if (choices.length === 1 && (parentChoices.length || exact.length === 1)) { return choices[0]; }
        if (choices.length === 1 && choices[0].createGroup) { return choices[0]; }
        if (!parentChoices.length && !exact.length && owned.length) {
            const folderName = node_path.basename(node_path.dirname(sourcePath));
            const named = owned.filter((choice) => choice.group.label.toLowerCase() === folderName.toLowerCase());
            if (named.length === 1) { return named[0]; }
            if (!named.length && queued.origin !== 'save') {
                const destinations = owned.filter((choice, index) => owned.findIndex((other) =>
                    other.project.prjID === choice.project.prjID &&
                    other.target.targetName === choice.target.targetName) === index);
                if (destinations.length === 1) {
                    const destination = destinations[0];
                    const group = new FileGroup(destination.project.prjID, folderName, false, destination.target.targetName);
                    return { ...destination, group, createGroup: true };
                }
            }
        }
        const select = async () => queued.cancelled ? undefined : vscode.window.showQuickPick(choices.map((choice) => ({
            label: choice.group.label,
            description: `${choice.project.label} / ${choice.target.targetName} — ${choice.project.uvprjFile.path}`,
            choice
        })), { placeHolder: `选择 ${node_path.dirname(sourcePath)} 中新文件所属的 Keil 分组` });
        const pick = this.autoAddPicker.then(select);
        this.autoAddPicker = pick.then(() => undefined, () => undefined);
        const selected = await pick;
        if (!selected && queued.origin !== 'save') {
            // One dismissal applies to the other files already waiting from this folder.
            for (const pending of this.queuedAutoAdds) {
                if (pending.origin !== 'save' && normalizedFileKey(node_path.dirname(pending.path)) === directory) {
                    pending.cancelled = true;
                }
            }
        }
        if (!selected || queued.cancelled || normalizedFileKey(queued.path) !== normalizedFileKey(sourcePath)) {
            return undefined;
        }
        await this.context.workspaceState.update(this.autoAddMappingsKey, {
            ...this.getAutoAddMappings(),
            [directory]: {
                projectPath: selected.choice.project.uvprjFile.path,
                targetName: selected.choice.target.targetName,
                groupName: selected.choice.group.label
            }
        });
        return selected.choice;
    }

    private async addNewSavedFile(queued: QueuedAutoAdd) {
        for (let attempt = 0; attempt < 3 && !queued.cancelled; attempt++) {
            const sourcePath = queued.path;
            if (!new File(sourcePath).IsFile() || !isAutoAddSource(sourcePath)) { return; }
            const chosen = await this.chooseAutoAddDestination(sourcePath, queued);
            if (queued.cancelled) { return; }
            if (normalizedFileKey(queued.path) !== normalizedFileKey(sourcePath)) { continue; }
            if (!chosen) { return; }
            queued.projectId = chosen.project.prjID;
            const project = this.prjList.get(chosen.project.prjID);
            const target = project?.getTargetByName(chosen.target.targetName);
            const group = chosen.createGroup ? chosen.group :
                target?.getFileGroups().find((item) => item.label === chosen.group.label);
            if (!project || !target || !group || !new File(sourcePath).IsFile()) { return; }
            const applied = await this.addSelectedFiles(project, target, group, [sourcePath], [], queued, chosen.createGroup);
            if (applied || queued.cancelled) { return; }
        }
    }

    private async serializeProjectEdit<T>(project: KeilProject, edit: () => Promise<T>): Promise<T> {
        const key = project.prjID;
        const previous = this.projectEditQueues.get(key) || Promise.resolve();
        let release: (ok: boolean) => void = () => {};
        const gate = new Promise<boolean>((resolve) => { release = resolve; });
        this.projectEditQueues.set(key, gate);
        await previous;
        try {
            if (this.prjList.get(key) !== project) {
                throw new Error('所选 Keil 工程已关闭。');
            }
            const result = await edit();
            release(true);
            return result;
        } catch (error) {
            release(false);
            throw error;
        } finally {
            if (this.projectEditQueues.get(key) === gate) { this.projectEditQueues.delete(key); }
        }
    }

    async loadWorkspace(forcePrompt: boolean = false) {
        const folders = vscode.workspace.workspaceFolders || [];
        const settings = ResourceManager.getInstance();
        const normalize = (path: string) => node_path.resolve(path);
        const key = (path: string) => process.platform === 'win32' ? normalize(path).toLowerCase() : normalize(path);
        const isExcluded = (path: string) => {
            const uri = vscode.Uri.file(path);
            const folder = vscode.workspace.getWorkspaceFolder(uri);
            const relative = folder ? node_path.relative(folder.uri.fsPath, path).replace(/\\/g, '/').toLowerCase() : '';
            const excludeList = settings.getProjectExcludeList(uri).map((entry) => entry.replace(/\\/g, '/').toLowerCase());
            return excludeList.includes(node_path.basename(path).toLowerCase()) || excludeList.includes(relative);
        };
        const saved = this.context.workspaceState.get<string[]>(this.savedProjectsKey, []);
        const pending = this.context.globalState?.get<{ folderPath: string; projectPath: string; timestamp: number }>(
            this.pendingLauncherKey);
        let launchedFromPending = false;
        if (pending && Date.now() - pending.timestamp < 60000 &&
            folders.some((folder) => normalizedFileKey(folder.uri.fsPath) === normalizedFileKey(pending.folderPath))) {
            await this.context.globalState?.update(this.pendingLauncherKey, undefined);
            if (/\.uvprojx?$/i.test(pending.projectPath) && new File(pending.projectPath).IsFile()) {
                try {
                    const project = await this.openProject(pending.projectPath);
                    await this.rememberProject(pending.projectPath);
                    this.setCurrentProject(project);
                    launchedFromPending = true;
                } catch (error) {
                    vscode.window.showErrorMessage(`打开 Keil 工程失败：${pending.projectPath}。${(<Error>error).message}`);
                }
            }
        }
        const resolveLocation = (location: string, folder = folders[0]) =>
            node_path.resolve(folder?.uri.fsPath || process.cwd(), expandProjectLocation(location, folders, folder));
        const locations = settings.getProjectFileLocationList().concat(saved).map((location) => resolveLocation(location));
        for (const folder of folders) {
            locations.push(...settings.getFolderProjectFileLocations(folder.uri).map((location) => resolveLocation(location, folder)));
        }
        for (const projectPath of new Set(locations)) {
            if (!/\.uvprojx?$/i.test(projectPath) || !new File(projectPath).IsFile()) { continue; }
            try {
                await this.openProject(projectPath);
            } catch (error) {
                vscode.window.showErrorMessage(`打开 Keil 工程失败：${projectPath}。${(<Error>error).message}`);
            }
        }

        if (folders.length === 0) {
            return;
        }

        const found = await this.findWorkspaceProjects();
        // Keep top-level projects discoverable even when a workspace search excludes them.
        const paths = new Map<string, string>();
        for (const folder of folders) {
            const root = new File(folder.uri.fsPath);
            if (root.IsDir()) {
                root.GetList([/\.uvprojx?$/i], File.EMPTY_FILTER).forEach((file) => paths.set(key(file.path), file.path));
            }
        }
        found.forEach((uri) => paths.set(key(uri.fsPath), normalize(uri.fsPath)));
        paths.forEach((_path, id) => this.discoveredProjects.add(id));
        const nested = Array.from(paths.values())
            .filter((path) => !isExcluded(path) && !this.prjList.has(getMD5(key(path))))
            .filter((path) => new File(path).IsFile());

        const restoringSelection = launchedFromPending || saved.length > 0 ||
            this.context.workspaceState.get<boolean>(this.discoveryPromptedKey, false);
        if (!forcePrompt && restoringSelection) { return; }
        if (nested.length === 1 && !this.prjList.size && !forcePrompt) {
            try {
                await this.openProject(nested[0]);
                await this.rememberProject(nested[0]);
            } catch (error) {
                vscode.window.showErrorMessage(`打开 Keil 工程失败：${nested[0]}。${(<Error>error).message}`);
            }
        } else if (nested.length > 0) {
            const choices = nested.map((path) => {
                const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(path));
                return { label: folder ? node_path.relative(folder.uri.fsPath, path) : path,
                    description: folder ? folder.name : '', projectPath: path };
            });
            const selected = await vscode.window.showQuickPick(choices, {
                canPickMany: true,
                placeHolder: '选择要加载的 Keil 工程；当前 VS Code 工作区不会切换'
            });
            await this.context.workspaceState.update(this.discoveryPromptedKey, true);
            if (selected) {
                for (const choice of selected) {
                    try {
                        await this.openProject(choice.projectPath);
                        await this.rememberProject(choice.projectPath);
                    } catch (error) {
                        vscode.window.showErrorMessage(`打开 Keil 工程失败：${choice.projectPath}。${(<Error>error).message}`);
                    }
                }
            }
        } else if (forcePrompt && nested.length === 0) {
            vscode.window.showInformationMessage('当前工作区没有找到其他 Keil 工程。');
        }
    }

    async rememberProject(path: string) {
        const selected = this.context.workspaceState.get<string[]>(this.savedProjectsKey, []);
        const fullPath = node_path.resolve(path);
        if (!selected.some((entry) => entry.toLowerCase() === fullPath.toLowerCase())) {
            await this.context.workspaceState.update(this.savedProjectsKey, selected.concat(fullPath));
        }
    }

    async openProject(path: string): Promise<KeilProject> {

        const fullPath = node_path.resolve(path);
        const file = new File(fullPath);
        if (!/\.uvprojx?$/i.test(fullPath) || !file.IsFile()) {
            throw new Error(`Keil 工程文件不存在：${fullPath}`);
        }
        const key = normalizedFileKey(fullPath);
        this.discoveredProjects.add(key);
        const existing = this.prjList.get(getMD5(key)) || this.openingProjects.get(key);
        if (existing) { return existing; }
        const loading = this.loadProject(file);
        this.openingProjects.set(key, loading);
        try { return await loading; }
        finally { this.openingProjects.delete(key); }
    }

    private async loadProject(file: File): Promise<KeilProject> {
        const project = new KeilProject(file, async (header) => {
            // Header repair also runs with automatic file import disabled. Refresh projects
            // before accepting a workspace-wide match from a newly copied board.
            if (vscode.workspace.getWorkspaceFolder(vscode.Uri.file(header))) {
                (await this.findWorkspaceProjects()).forEach((uri) => this.discoveredProjects.add(normalizedFileKey(uri.fsPath)));
            }
            const nearest = this.nearestProjects(node_path.dirname(header));
            return !nearest.length || (nearest.length === 1 && nearest[0] === normalizedFileKey(file.path));
        });
        try { await project.load(); }
        catch (error) { project.close(); throw error; }
        this.autoCreateLauncherForProject(file.path, project);
        project.on('dataChanged', () => this.updateView());
        this.prjList.set(project.prjID, project);
        if (!this.currentActiveProject) {
            this.currentActiveProject = project;
            project.active();
        }
        this.updateView();
        return project;
    }

    private autoCreateLauncherForProject(uvprojPath: string, project: KeilProject) {
        const autoCreate = vscode.workspace.getConfiguration('KeilAssistant', vscode.Uri.file(uvprojPath))
            .get<boolean>('Project.AutoCreateLauncher', true);
        if (!autoCreate) { return; }
        const folders = (vscode.workspace.workspaceFolders || []).map((folder) => folder.uri.fsPath);
        const workspaceRoot = resolveWorkspaceRootForProject(uvprojPath, folders);
        try {
            ensureKeilLauncherFile(uvprojPath, workspaceRoot, { forceUpdateFolder: false });
        } catch (error) {
            project.logger.log(`[Warn] Could not create Keil launcher file: ${(<Error>error).message}`);
        }
    }

    async createLauncherCommand(view?: IView) {
        const project = await this.chooseProject(view);
        if (!project) { return; }
        const folders = (vscode.workspace.workspaceFolders || []).map((folder) => folder.uri.fsPath);
        const workspaceRoot = resolveWorkspaceRootForProject(project.uvprjFile.path, folders);
        try {
            const result = ensureKeilLauncherFile(project.uvprjFile.path, workspaceRoot, { forceUpdateFolder: true });
            void syncWindowsLauncherAssociation({
                extensionPath: this.context.extensionPath,
                globalStoragePath: this.context.globalStoragePath,
                appRoot: vscode.env?.appRoot,
                execPath: process.execPath
            }).catch((error) => project.logger.log(`[Warn] Could not sync Windows launcher association: ${(<Error>error).message}`));
            const action = await vscode.window.showInformationMessage(
                `已生成 VS Code 工程入口文件：${result.launcherPath}（双击即可用 VS Code 打开完整项目）`,
                '在文件夹中显示'
            );
            if (action === '在文件夹中显示') {
                await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(result.launcherPath));
            }
        } catch (error) {
            vscode.window.showErrorMessage(`生成 VS Code 工程入口文件失败：${(<Error>error).message}`);
        }
    }

    async openFromLauncherFile(launcherPath: string) {
        const parsed = readKeilLauncherFile(launcherPath);
        if (!parsed) {
            throw new Error(`无效的 Keil VS Code 工程入口文件：${launcherPath}`);
        }
        if (!fs.existsSync(parsed.folderPath) || !fs.statSync(parsed.folderPath).isDirectory()) {
            throw new Error(`找不到工程根目录：${parsed.folderPath}`);
        }
        const folders = vscode.workspace.workspaceFolders || [];
        if (folders.length === 0) {
            await this.openLauncherWorkspace(parsed.folderPath, parsed.projectPath, false);
            return;
        }
        const project = await this.openProject(parsed.projectPath);
        await this.rememberProject(parsed.projectPath);
        this.setCurrentProject(project);
    }

    async handleOpenedLauncherDocument(document: vscode.TextDocument, initialLoad: Promise<void>) {
        if (document.uri.scheme !== 'file' || !isKeilLauncherFile(document.uri.fsPath)) { return; }
        const docKey = normalizedFileKey(document.uri.fsPath);
        if (this.handlingLaunchers.has(docKey)) { return; }
        const activeDocument = vscode.window.activeTextEditor?.document;
        if (!activeDocument || activeDocument.uri.scheme !== 'file' ||
            normalizedFileKey(activeDocument.uri.fsPath) !== docKey) {
            return;
        }

        const parsed = parseKeilLauncherText(document.getText(), document.uri.fsPath) ||
            readKeilLauncherFile(document.uri.fsPath);
        if (!parsed) {
            vscode.window.showErrorMessage(`无法解析 Keil VS Code 工程入口文件：${document.uri.fsPath}`);
            return;
        }
        if (!fs.existsSync(parsed.folderPath) || !fs.statSync(parsed.folderPath).isDirectory()) {
            vscode.window.showErrorMessage(`找不到工程根目录：${parsed.folderPath}`);
            return;
        }

        const folders = vscode.workspace.workspaceFolders || [];
        const inCurrentWorkspace = folders.some((folder) => isPathAtOrUnder(parsed.projectPath, folder.uri.fsPath) &&
            isPathAtOrUnder(parsed.folderPath, folder.uri.fsPath));
        if (inCurrentWorkspace) {
            await initialLoad;
            if (/\.uvprojx?$/i.test(parsed.projectPath) && fs.existsSync(parsed.projectPath)) {
                try {
                    const project = await this.openProject(parsed.projectPath);
                    await this.rememberProject(parsed.projectPath);
                    this.setCurrentProject(project);
                } catch (error) {
                    vscode.window.showErrorMessage(`打开 Keil 工程失败：${(<Error>error).message}`);
                }
            }
            return;
        }

        this.handlingLaunchers.add(docKey);
        try {
            if (vscode.window.activeTextEditor?.document.uri.scheme === 'file' &&
                normalizedFileKey(vscode.window.activeTextEditor.document.uri.fsPath) === docKey) {
                await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
            }
            await this.openLauncherWorkspace(parsed.folderPath, parsed.projectPath, folders.length > 0);
        } finally {
            setTimeout(() => this.handlingLaunchers.delete(docKey), 1500);
        }
    }

    private async openLauncherWorkspace(folderPath: string, projectPath: string, openInNewWindow: boolean) {
        if (this.context.globalState) {
            await this.context.globalState.update(this.pendingLauncherKey, {
                folderPath,
                projectPath,
                timestamp: Date.now()
            });
        }
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(folderPath), openInNewWindow);
    }

    private findWorkspaceProjects() {
        return vscode.workspace.findFiles('**/*.{uvproj,uvprojx,UVPROJ,UVPROJX}',
            '**/{.git,node_modules,Objects,Listings,build,dist}/**');
    }

    async closeProject(pID: string) {
        const prj = this.prjList.get(pID);
        if (prj) {
            const wasActive = this.currentActiveProject === prj;
            prj.deactive();
            prj.close();
            this.prjList.delete(pID);
            if (wasActive) {
                this.currentActiveProject = this.prjList.values().next().value;
                this.currentActiveProject?.active();
            }
            this.updateView();
            const selected = this.context.workspaceState.get<string[]>(this.savedProjectsKey, []);
            await this.context.workspaceState.update(this.savedProjectsKey,
                selected.filter((path) => normalizedFileKey(path) !== normalizedFileKey(prj.uvprjFile.path)));
        }
    }

    private async chooseProject(view?: IView): Promise<KeilProject | undefined> {
        if (view) {
            const project = this.prjList.get(view.prjID);
            if (!project) { vscode.window.showWarningMessage('所选 Keil 工程已关闭。'); }
            return project;
        }
        const projects = Array.from(this.prjList.values());
        if (projects.length === 0) {
            vscode.window.showWarningMessage('请先打开 Keil 工程。');
            return undefined;
        }
        if (projects.length === 1) { return projects[0]; }
        const selected = await vscode.window.showQuickPick(projects.map((project) => ({
            label: project.label,
            description: project.uvprjFile.path,
            project
        })), { placeHolder: '选择 Keil 工程' });
        return selected?.project;
    }

    async closeProjectFromCommand(view?: IView) {
        const project = await this.chooseProject(view);
        if (project) { await this.closeProject(project.prjID); }
    }

    async activeProject(view?: IView) {
        const project = await this.chooseProject(view);
        if (project) { this.setCurrentProject(project); }
    }

    async switchTargetByProject(view?: IView) {
        const prj = await this.chooseProject(view);
        if (prj) {
            const tList = prj.getTargets();
            if (tList.length === 0) {
                vscode.window.showWarningMessage(`${prj.label} 中没有 Keil 编译目标。`);
                return;
            }
            const targetName = await vscode.window.showQuickPick(tList.map((ele) => { return ele.targetName; }), {
                canPickMany: false,
                placeHolder: '选择 Keil 编译目标'
            });
            if (targetName) {
                this.setCurrentProject(prj, targetName);
            }
        }
    }

    private setCurrentProject(project: KeilProject, targetName?: string) {
        if (this.prjList.get(project.prjID) !== project) { return; }
        if (targetName !== undefined) {
            if (!project.getTargetByName(targetName)) { return; }
            project.setActiveTarget(targetName);
        }
        if (this.currentActiveProject !== project) {
            this.currentActiveProject?.deactive();
            this.currentActiveProject = project;
            project.active();
        }
        this.updateView(true);
    }

    async selectActiveTarget() {
        const choices = Array.from(this.prjList.values()).reduce<Array<{
            label: string; description: string; detail: string; project: KeilProject; target: Target;
        }>>((items, project) => items.concat(project.getTargets().map((target) => ({
            label: target.targetName,
            description: project.label,
            detail: project.uvprjFile.path,
            project,
            target
        }))), []);
        if (!choices.length) {
            vscode.window.showWarningMessage('请先打开包含编译目标的 Keil 工程。');
            return;
        }
        const selected = await vscode.window.showQuickPick(choices, { placeHolder: '选择当前 Keil 工程和编译目标' });
        if (!selected) { return; }
        this.setCurrentProject(selected.project, selected.target.targetName);
    }

    async prepareDownload(target: Target): Promise<Target | undefined> {
        try {
            await this.syncProbe(target);
            return this.getLiveTarget(target);
        } catch (error) {
            vscode.window.showWarningMessage('自动选择下载工具失败，已取消下载：' + (<Error>error).message);
            return undefined;
        }
    }

    // Background detection and explicit downloads share the same serialized, guarded write.
    async syncProbe(target: Target, stillActive?: () => boolean): Promise<void> {
        const project = this.prjList.get(target.prjID);
        if (!project || project !== target.project) { return; }
        const projectPath = project.uvprjFile.path;
        if (!(target instanceof ArmTarget) || !/\.uvprojx$/i.test(projectPath)) { return; }
        const name = target.targetName;
        const key = probeModeKey(projectPath, name);
        await this.serializeProjectEdit(project, async () => {
            if (stillActive && !stillActive()) { return; }
            const preference = this.context.workspaceState.get<boolean>(key);
            if (preference === false) { return; }
            const config = await readKeilDownloadConfiguration(projectPath, name);
            if (!useAutoProbe(preference, config.mode, config.driver) || !config.cpuDll) { return; }
            const uv4 = ResourceManager.getInstance().getArmUV4Path();
            const driver = await detectDriver(uv4, config.cpuDll, config.driver, await queryWindowsUsbDevices());
            if (!driver || (config.mode === 'debug' && !config.missingMonitor && driverKey(config.driver) === driverKey(driver.dll))) { return; }
            const check = () => {
                if (stillActive && (!stillActive() || this.currentActiveProject !== project ||
                    project.getActiveTarget()?.targetName !== name)) {
                    throw new Error('当前 Target 已切换。');
                }
                if (!this.getLiveTarget(target) || project.getTargets().some(t => t.hasRunningTask())) {
                    throw new Error('工程已关闭或有正在运行的任务。');
                }
                const paths = [projectPath, projectPath.replace(/\.uvprojx$/i, '.uvoptx')].map(driverKey);
                if (vscode.workspace.textDocuments?.some(doc => doc.isDirty && paths.includes(driverKey(doc.fileName)))) {
                    throw new Error('请先保存 Keil 工程和调试选项文件。');
                }
            };
            check();
            const current = await readKeilDownloadConfiguration(projectPath, name);
            if (current.cpuDll !== config.cpuDll || current.mode !== config.mode ||
                current.driver !== config.driver || current.missingMonitor !== config.missingMonitor ||
                ResourceManager.getInstance().getArmUV4Path() !== uv4) {
                throw new Error('Keil 配置已变化，请稍后重试。');
            }
            await setKeilDownloadDriver(projectPath, name, driver.dll,
                device => generateKeilDefaultOptions(uv4, device), check);
        });
    }

    async selectDownloadTool(view?: IView) {
        const target = this.getTarget(view);
        if (!target) { return; }
        if (!(target instanceof ArmTarget)) {
            vscode.window.showInformationMessage('切换下载工具适用于 Keil MDK 的 .uvprojx 工程。');
            return;
        }
        const project = this.prjList.get(target.prjID);
        if (!project) { return; }
        const projectPath = project.uvprjFile.path;
        const targetName = target.targetName;
        const checkTarget = () => {
            const live = project.getTargetByName(targetName);
            if (this.prjList.get(project.prjID) !== project || !live) { throw new Error('所选 Keil Target 已关闭。'); }
            if (live.hasRunningTask()) { throw new Error('请在当前 Keil 任务结束后切换下载工具。'); }
        };
        try {
            checkTarget();
            const config = await readKeilDownloadConfiguration(projectPath, targetName);
            const uv4 = ResourceManager.getInstance().getArmUV4Path();
            const drivers = await getInstalledDebugDrivers(uv4, config.cpuDll);
            if (!drivers.length) {
                throw new Error('TOOLS.INI 中没有适用于当前 Target 的已安装 Keil 调试驱动。');
            }
            const key = probeModeKey(projectPath, targetName);
            const auto = useAutoProbe(this.context.workspaceState.get<boolean>(key), config.mode, config.driver);
            const selected = await vscode.window.showQuickPick([{
                label: '$(plug) 自动识别',
                description: auto ? '当前模式' : '',
                detail: '插入下载器后自动切换当前 Target 的驱动，不会自动烧录',
                driver: undefined
            }, ...drivers.map(driver => ({
                label: driver.label,
                description: driverKey(driver.dll) === driverKey(config.driver) ? '工程当前驱动' : '',
                detail: '手动固定 · ' + driver.dll,
                driver
            }))], { placeHolder: targetName + ' · 自动识别或手动固定下载工具' });
            if (!selected) { return; }
            const driver = selected.driver;
            await this.serializeProjectEdit(project, async () => {
                checkTarget();
                if (!driver) {
                    await this.context.workspaceState.update(key, true);
                    return;
                }
                if (!await vscode.workspace.saveAll()) { return; }
                const current = await readKeilDownloadConfiguration(projectPath, targetName);
                if (current.cpuDll !== config.cpuDll || ResourceManager.getInstance().getArmUV4Path() !== uv4) {
                    throw new Error('Keil 安装路径或当前 Target 的 CPU 驱动已变化，请重新选择。');
                }
                const changed = await setKeilDownloadDriver(projectPath, targetName, driver.dll,
                    (device) => generateKeilDefaultOptions(uv4, device), checkTarget);
                await this.context.workspaceState.update(key, false);
                if (changed) {
                    vscode.window.setStatusBarMessage('$(check) ' + targetName + ' 下载工具已切换为 ' + selected.label, 4000);
                }
            });
        } catch (error) {
            vscode.window.showWarningMessage('无法切换 Keil 下载工具：' + (<Error>error).message);
        }
    }

    async createGroup(view?: IView) {
        try {
            const project = await this.chooseProject(view);
            const target = view?.contextVal === 'Target' ? project?.getTargetByName(view.label) : project?.getActiveTarget();
            if (!project || !target) {
                vscode.window.showWarningMessage('请先打开 Keil 工程并选择编译目标。');
                return;
            }
            const name = await vscode.window.showInputBox({
                prompt: `在 ${project.label} / ${target.targetName} 中新建分组`,
                placeHolder: '输入分组名，例如 Application/User',
                validateInput: (value) => {
                    if (!value.trim()) { return '请输入分组名。'; }
                    if (/[\u0000-\u001f]/.test(value)) { return '分组名不能包含控制字符。'; }
                    return undefined;
                }
            });
            if (name === undefined) { return; }
            await this.serializeProjectEdit(project, async () => {
                if (!await vscode.workspace.saveAll()) { return; }
                const result = await createGroupInKeilProject(project.uvprjFile.path, target.targetName, name);
                if (result.status === 'already-present') {
                    vscode.window.showInformationMessage(`${target.targetName} 中已存在 Keil 分组 ${name.trim()}。`);
                } else {
                    await project.reload();
                    vscode.window.showInformationMessage(`已在 ${target.targetName} 中新建 Keil 分组 ${name.trim()}。`);
                }
            });
        } catch (error) {
            vscode.window.showErrorMessage(`新建 Keil 分组失败：${(<Error>error).message}`);
        }
    }

    async removeGroup(item?: FileGroup) {
        if (!(item instanceof FileGroup)) {
            const choices = Array.from(this.prjList.values()).reduce<Array<{
                label: string; description: string; group: FileGroup;
            }>>((list, project) => {
                project.getTargets().forEach((target) => target.getFileGroups().forEach((group) =>
                    list.push({ label: group.label,
                        description: `${project.label} / ${target.targetName} — ${project.uvprjFile.path}`, group })));
                return list;
            }, []);
            if (!choices.length) {
                vscode.window.showWarningMessage('已打开的 Keil 工程中没有可删除的分组。');
                return;
            }
            item = (await vscode.window.showQuickPick(choices, { placeHolder: '选择要删除的 Keil 分组' }))?.group;
        }
        if (!item) { return; }
        const project = this.prjList.get(item.prjID);
        const target = project?.getTargetByName(item.targetName);
        const group = target?.getFileGroups().find((candidate) => candidate.label === item!.label);
        if (!project || !target || !group) {
            vscode.window.showWarningMessage('所选 Keil 分组已不存在。');
            return;
        }
        if (group.sources.length) {
            const answer = await vscode.window.showWarningMessage(
                `删除 ${target.targetName} / ${group.label} 分组及其中 ${group.sources.length} 个工程文件引用？磁盘文件会保留。`,
                { modal: true }, '删除分组');
            if (answer !== '删除分组') { return; }
        }
        try {
            await this.serializeProjectEdit(project, async () => {
                if (!await vscode.workspace.saveAll()) { return; }
                const result = await removeGroupFromKeilProject(project.uvprjFile.path,
                    target.targetName, group.label);
                if (result.status === 'not-present') {
                    vscode.window.showInformationMessage(`${group.label} 已不在 ${target.targetName} 中。`);
                    return;
                }
                const mappings = this.getAutoAddMappings();
                for (const folder of Object.keys(mappings)) {
                    const mapping = mappings[folder];
                    if (normalizedFileKey(mapping.projectPath) === normalizedFileKey(project.uvprjFile.path) &&
                        mapping.targetName === target.targetName && mapping.groupName === group.label) {
                        delete mappings[folder];
                    }
                }
                await this.context.workspaceState.update(this.autoAddMappingsKey, mappings);
                await project.reload();
                vscode.window.showInformationMessage(`已删除 Keil 分组 ${group.label}；磁盘文件已保留。`);
            });
        } catch (error) {
            vscode.window.showErrorMessage(`删除 Keil 分组失败：${(<Error>error).message}`);
        }
    }

    async removeFile(item?: Source) {
        if (!(item instanceof Source)) {
            const choices = Array.from(this.prjList.values()).reduce<Array<{ label: string; description: string; source: Source }>>(
                (list, project) => {
                    project.getTargets().forEach((target) => target.getFileGroups().forEach((group) =>
                        group.sources.forEach((source) => list.push({
                            label: source.label,
                            description: `${project.label} / ${target.targetName} / ${group.label} — ${source.file.path}`,
                            source
                        }))));
                    return list;
                }, []);
            if (choices.length === 0) {
                vscode.window.showWarningMessage('已打开的 Keil 工程中没有可移除的文件引用。');
                return;
            }
            const selected = await vscode.window.showQuickPick(choices, {
                placeHolder: '选择要移除的工程文件引用（不会删除磁盘文件）'
            });
            item = selected?.source;
        }
        if (!item) { return; }
        if (!item.targetName || !item.groupName) {
            vscode.window.showWarningMessage('请选择 Keil 分组中直接列出的文件。');
            return;
        }
        const project = this.prjList.get(item.prjID);
        if (!project) {
            vscode.window.showWarningMessage('所选 Keil 工程已关闭。');
            return;
        }
        const source = item;
        try {
            await this.serializeProjectEdit(project, async () => {
                if (!await vscode.workspace.saveAll()) { return; }
                const result = await removeFileFromKeilProject(project.uvprjFile.path,
                    source.targetName!, source.groupName!, source.file.path);
                if (result.status === 'not-present') {
                    vscode.window.showInformationMessage(`${source.label} 已不在 ${source.targetName} / ${source.groupName} 中。`);
                } else {
                    await project.reload();
                    vscode.window.showInformationMessage(`已从 Keil 工程移除 ${source.label} 的引用，磁盘文件已保留。`);
                }
            });
        } catch (error) {
            vscode.window.showErrorMessage(`从 Keil 工程移除文件引用失败：${(<Error>error).message}`);
        }
    }

    private collectKeilFiles(uris: readonly vscode.Uri[]): { paths: string[]; skipped: string[] } {
        const paths: string[] = [];
        const skipped: string[] = [];
        const seen = new Set<string>();
        for (const uri of uris) {
            if (!uri || uri.scheme !== 'file') {
                skipped.push('非本地文件');
                continue;
            }
            const sourcePath = uri.fsPath;
            const key = node_path.resolve(sourcePath);
            const normalizedKey = process.platform === 'win32' ? key.toLowerCase() : key;
            if (seen.has(normalizedKey)) { continue; }
            seen.add(normalizedKey);
            if (!new File(sourcePath).IsFile()) {
                skipped.push(`${node_path.basename(sourcePath)}（不是已保存的文件）`);
            } else if (!getKeilFileType(sourcePath)) {
                skipped.push(`${node_path.basename(sourcePath)}（不支持的文件类型）`);
            } else {
                paths.push(sourcePath);
            }
        }
        return { paths, skipped };
    }

    private reportSkippedFiles(skipped: string[]): string {
        const examples = skipped.slice(0, 3).join('、');
        return skipped.length > 3 ? `${examples}，另有 ${skipped.length - 3} 项` : examples;
    }

    private isCHeaderFile(sourcePath: string): boolean {
        return /\.(h|hpp|hxx|hh)$/i.test(sourcePath);
    }

    private async addSelectedFiles(project: KeilProject, target: Target, group: FileGroup,
        sourcePaths: string[], initiallySkipped: string[], queued?: QueuedAutoAdd, createGroup = false): Promise<boolean> {
        return this.serializeProjectEdit(project, async () => {
            const checkSelection = () => {
                if (this.prjList.get(project.prjID) !== project) { throw new Error('所选 Keil 工程已关闭。'); }
                if (queued && (queued.cancelled || normalizedFileKey(queued.path) !== normalizedFileKey(sourcePaths[0]) ||
                    !new File(sourcePaths[0]).IsFile())) { throw new AutoAddSourceChanged(); }
            };
            try {
                checkSelection();
                if ((!queued || createGroup) && !await vscode.workspace.saveAll()) { return true; }
                checkSelection();
                await this.addSelectedFilesNow(project, target, group, sourcePaths, initiallySkipped,
                    !!queued && queued.origin !== 'save', createGroup, checkSelection);
                return true;
            } catch (error) {
                if (error instanceof AutoAddSourceChanged) { return false; }
                throw error;
            }
        });
    }

    private async addSelectedFilesNow(project: KeilProject, target: Target, group: FileGroup,
        sourcePaths: string[], initiallySkipped: string[], quiet: boolean, createGroup: boolean, checkSelection: () => void) {
        const skipped = initiallySkipped.slice();
        const paths = sourcePaths.filter((sourcePath) => {
            if (group.excludedFromBuild && getKeilFileType(sourcePath) !== '5') {
                skipped.push(`${node_path.basename(sourcePath)}（分组已排除编译）`);
                return false;
            }
            return true;
        });
        if (!paths.length) {
            vscode.window.showWarningMessage(`没有添加文件：${this.reportSkippedFiles(skipped)}`);
            return;
        }
        const headerDirs = new Map<string, string>();
        paths.forEach((sourcePath) => {
            const directory = node_path.dirname(sourcePath);
            if (!this.isCHeaderFile(sourcePath) && !(isAutoAddSource(sourcePath) &&
                fs.readdirSync(directory).some((name) => this.isCHeaderFile(name)))) { return; }
            const key = process.platform === 'win32' ? directory.toLowerCase() : directory;
            headerDirs.set(key, directory);
        });
        const { results, includeChanged, includeErrors } = await addFilesWithIncludePaths(project.uvprjFile.path,
            target.targetName, group.label, paths, Array.from(headerDirs.values()), createGroup, checkSelection);

        const added = results.filter((result) => result.status === 'added').length;
        if (added || includeChanged) {
            try { await project.reload(); }
            catch (error) {
                vscode.window.showWarningMessage(`Keil 工程已更新，但工程树刷新失败：${(<Error>error).message}`);
                return;
            }
        }
        if (quiet && !skipped.length && !includeErrors.length) {
            if (added) {
                vscode.window.setStatusBarMessage(`$(check) 已将 ${added} 个文件加入 Keil ${group.label} 分组`, 5000);
            } else if (includeChanged) {
                vscode.window.setStatusBarMessage(`$(check) 已为 ${target.targetName} 补充 ${includeChanged} 个头文件搜索路径`, 5000);
            }
            return;
        }
        if (paths.length === 1 && skipped.length === 0 && includeErrors.length === 0) {
            const fileName = node_path.basename(paths[0]);
            const result = results[0];
            if (result.status === 'already-present') {
                vscode.window.showInformationMessage(`${fileName} 已在 ${target.targetName} / ${result.groupName} 分组中${includeChanged ? '；已将头文件目录加入 IncludePath' : ''}。`);
            } else {
                this.showAddedFilesMessage(`已将 ${fileName} 加入 ${target.targetName} / ${group.label} 分组${includeChanged ? '，并将其目录加入 IncludePath' : ''}。`);
            }
            return;
        }

        const already = results.map((result, index) => result.status === 'already-present'
            ? `${node_path.basename(paths[index])} (${result.groupName})` : undefined)
            .filter((item): item is string => !!item);
        const summary = `Keil ${target.targetName} / ${group.label}：新增 ${added} 个，已存在 ${already.length} 个` +
            `${includeChanged ? `，新增头文件目录 ${includeChanged} 个` : ''}` +
            `${skipped.length ? `，跳过 ${skipped.length} 个` : ''}。`;
        const details = [
            already.length ? `已存在：${this.reportSkippedFiles(already)}。` : '',
            skipped.length ? `已跳过：${this.reportSkippedFiles(skipped)}。` : '',
            includeErrors.length ? `IncludePath 更新失败：${this.reportSkippedFiles(includeErrors)}。` : ''
        ].filter(Boolean).join(' ');
        if (skipped.length || includeErrors.length) {
            vscode.window.showWarningMessage(`${summary} ${details}`);
        } else {
            this.showAddedFilesMessage(`${summary} ${details}`);
        }
    }

    private async showAddedFilesMessage(message: string) {
        const help = 'Keil 工程树未刷新？';
        if (await vscode.window.showInformationMessage(message, help) === help) {
            vscode.window.showInformationMessage('切回 Keil，在工程的 Reload? 提示中选择“是”。要自动刷新，可在 ' +
                'Edit → Configuration → Editor 中勾选 Automatic reload of externally modified files。');
        }
    }

    async addFileToGroup(item?: FileGroup) {
        if (!(item instanceof FileGroup)) {
            const choices = Array.from(this.prjList.values()).reduce<Array<{ label: string; description: string; group: FileGroup }>>(
                (list, project) => {
                    project.getTargets().forEach((target) => target.getFileGroups().forEach((group) => list.push({
                        label: group.label,
                        description: `${project.label} / ${target.targetName}${group.excludedFromBuild ? ' — 已排除编译' : ''}`,
                        group
                    })));
                    return list;
                }, []);
            if (choices.length === 0) {
                vscode.window.showWarningMessage('没有可用的 Keil 分组，请先新建分组。');
                return;
            }
            const selected = await vscode.window.showQuickPick(choices, {
                placeHolder: '选择要添加文件的 Keil 分组'
            });
            item = selected?.group;
        }
        if (!item) { return; }
        const project = this.prjList.get(item.prjID);
        const target = project?.getTargetByName(item.targetName);
        const groupName = item.label;
        const group = target?.getFileGroups().find((candidate) => candidate.label === groupName);
        if (!project || !target || !group) {
            vscode.window.showWarningMessage('所选 Keil 分组已不可用。');
            return;
        }
        try {
            const selected = await vscode.window.showOpenDialog({
                openLabel: `添加到 ${item.label}`,
                canSelectFolders: false,
                canSelectMany: true,
                filters: { 'Keil 工程文件': Array.from(SUPPORTED_KEIL_FILE_EXTENSIONS, (extension) => extension.slice(1)) }
            });
            if (!selected || !selected.length) { return; }
            const { paths, skipped } = this.collectKeilFiles(selected);
            if (!paths.length) {
                vscode.window.showWarningMessage(`请选择已保存的 Keil 源文件、汇编文件、库文件或头文件。${this.reportSkippedFiles(skipped)}`);
                return;
            }
            await this.addSelectedFiles(project, target, group, paths, skipped);
        } catch (error) {
            vscode.window.showErrorMessage(`将文件添加到 Keil 分组失败：${(<Error>error).message}`);
        }
    }

    async addFileFromVSCode(uri?: vscode.Uri, selectedUris?: vscode.Uri[]) {
        try {
            let sourceUris = selectedUris && selectedUris.length ? selectedUris :
                uri && uri.scheme === 'file' ? [uri] : [];
            if (!sourceUris.length) {
                const selected = await vscode.window.showOpenDialog({
                    openLabel: '添加到 Keil 工程',
                    canSelectFolders: false,
                    canSelectMany: true,
                    filters: { 'Keil 工程文件': Array.from(SUPPORTED_KEIL_FILE_EXTENSIONS, (extension) => extension.slice(1)) }
                });
                sourceUris = selected || [];
            }
            if (!sourceUris.length) { return; }
            const { paths, skipped } = this.collectKeilFiles(sourceUris);
            if (!paths.length) {
                vscode.window.showWarningMessage(`请选择已保存的 Keil 源文件、汇编文件、库文件或头文件。${this.reportSkippedFiles(skipped)}`);
                return;
            }

            if (!this.prjList.size) { await this.loadWorkspace(); }
            const projects = Array.from(this.prjList.values());
            if (!projects.length) {
                vscode.window.showWarningMessage('请先打开 Keil .uvproj 或 .uvprojx 工程。');
                return;
            }

            let project: KeilProject | undefined;
            if (projects.length === 1) {
                project = projects[0];
            } else {
                const choices = projects.map((item) => ({
                    label: item.label,
                    description: item.uvprjFile.path,
                    project: item
                }));
                const selected = await vscode.window.showQuickPick(choices, {
                    placeHolder: '选择文件所属的 Keil 工程'
                });
                project = selected?.project;
            }
            if (!project) { return; }

            const targets = project.getTargets();
            let target: Target | undefined;
            if (targets.length === 1) {
                target = targets[0];
            } else {
                const selected = await vscode.window.showQuickPick(targets.map((item) => ({
                    label: item.targetName,
                    target: item
                })), { placeHolder: '选择要更新的 Keil 编译目标' });
                target = selected?.target;
            }
            if (!target) { return; }

            const hasBuildInput = paths.some((sourcePath) => getKeilFileType(sourcePath) !== '5');
            const groups = target.getFileGroups().filter((group) => !hasBuildInput || !group.excludedFromBuild);
            if (!groups.length) {
                vscode.window.showWarningMessage(hasBuildInput
                    ? '此编译目标中没有可参与编译的 Keil 分组。'
                    : '此编译目标中没有 Keil 分组，请先新建分组。');
                return;
            }
            let group: FileGroup | undefined;
            if (groups.length === 1) {
                group = groups[0];
            } else {
                const selected = await vscode.window.showQuickPick(groups.map((item) => ({
                    label: item.label,
                    description: item.excludedFromBuild ? '已排除编译' : '',
                    group: item
                })), { placeHolder: '选择文件所属的 Keil 分组' });
                group = selected?.group;
            }
            if (!group) { return; }
            await this.addSelectedFiles(project, target, group, paths, skipped);
        } catch (error) {
            vscode.window.showErrorMessage(`将文件添加到 Keil 工程失败：${(<Error>error).message}`);
        }
    }

    getTarget(view?: IView): Target | undefined {
        if (view) {
            const prj = this.prjList.get(view.prjID);
            if (prj) {
                const targetName = view.contextVal === 'Target' ? view.label :
                    view instanceof FileGroup ? view.targetName :
                    view instanceof Source ? view.targetName : undefined;
                const target = targetName ? prj.getTargetByName(targetName) : prj.getActiveTarget();
                if (target) { return target; }
                vscode.window.showWarningMessage(`${prj.label} 中没有可用的 Keil 编译目标。`);
            } else {
                vscode.window.showWarningMessage('所选 Keil 工程已关闭。');
            }
        } else { // get active target
            if (this.currentActiveProject) {
                const target = this.currentActiveProject.getActiveTarget();
                if (target) { return target; }
                vscode.window.showWarningMessage(`${this.currentActiveProject.label} 中没有可用的 Keil 编译目标。`);
            } else {
                vscode.window.showWarningMessage('请先打开 Keil 工程。');
            }
        }
    }

    getActiveSelection(): { projectName: string; projectPath: string; targetName?: string } | undefined {
        const project = this.currentActiveProject;
        const target = project?.getActiveTarget();
        return project ? {
            projectName: project.label,
            projectPath: project.uvprjFile.path,
            targetName: target?.targetName
        } : undefined;
    }

    getLiveTarget(previous: Target): Target | undefined {
        const project = this.prjList.get(previous.prjID);
        return project === previous.project ? project.getTargetByName(previous.targetName) : undefined;
    }

    private static sameLogStamp(
        before?: { mtimeMs: number; size: number },
        after?: { mtimeMs: number; size: number }
    ): boolean {
        if (!after) { return true; }
        return !!before && before.mtimeMs === after.mtimeMs && before.size === after.size;
    }

    private async getTargetDownloadInfo(
        project: KeilProject,
        target: Target,
        usbDevices?: WindowsUsbDevice[]
    ): Promise<KeilToolDownloadInfo | undefined> {
        if (!(target instanceof ArmTarget) || !/\.uvprojx$/i.test(project.uvprjFile.path)) {
            return undefined;
        }
        try {
            const config = await readKeilDownloadConfiguration(project.uvprjFile.path, target.targetName);
            const autoDetect = useAutoProbe(
                this.context.workspaceState.get<boolean>(probeModeKey(project.uvprjFile.path, target.targetName)),
                config.mode,
                config.driver
            );
            const driverLabel = config.driver
                ? debugDriverLabel(config.driver)
                : (config.mode === 'external' ? '外部下载工具' : '未配置');
            const probe = config.driver
                ? getProbeConnection(config.driver, usbDevices)
                : { text: '未配置', detail: 'Target 尚未配置 Keil 调试驱动。' };
            return {
                mode: config.mode,
                driver: config.driver,
                driverLabel,
                autoDetect,
                usbStatus: probe.text,
                usbDetail: probe.detail
            };
        } catch (error) {
            return undefined;
        }
    }

    private missingToolchainMessage(target: Target): string | undefined {
        const resManager = ResourceManager.getInstance();
        const builderPath = resManager.getBuilderExe();
        if (!new File(builderPath).IsFile()) {
            return `找不到 Keil Assistant 编译工具：${builderPath}`;
        }
        const uv4Path = target instanceof C51Target ? resManager.getC51UV4Path() : resManager.getArmUV4Path();
        if (!uv4Path || !new File(uv4Path).IsFile()) {
            return '找不到 Keil UV4.exe。请在 VS Code 设置中配置 KeilAssistant.MDK.Uv4Path 或 KeilAssistant.C51.Uv4Path。';
        }
        return undefined;
    }

    createLanguageModelHost(getInitialLoad: () => Promise<void>): KeilLanguageModelHost {
        return {
            waitForReady: () => getInitialLoad(),
            getProjectsInfo: async (projectQuery?: string, includeFiles: boolean = true): Promise<KeilToolProjectInfo[]> => {
                const allProjects = Array.from(this.prjList.values());
                const selectedProjects = projectQuery?.trim()
                    ? [matchKeilProject(allProjects, this.currentActiveProject, projectQuery)]
                    : allProjects;
                if (!selectedProjects.length) { return []; }
                const hasUvprojx = selectedProjects.some((project) =>
                    /\.uvprojx$/i.test(project.uvprjFile.path) &&
                    project.getTargets().some((target) => target instanceof ArmTarget)
                );
                const usbDevices = hasUvprojx ? await queryWindowsUsbDevices().catch(() => undefined) : undefined;
                const result: KeilToolProjectInfo[] = [];
                for (const project of selectedProjects) {
                    const activeTarget = project.getActiveTarget();
                    const targets: KeilToolTargetInfo[] = [];
                    for (const target of project.getTargets()) {
                        const downloadTool = await this.getTargetDownloadInfo(project, target, usbDevices);
                        const targetInfo: KeilToolTargetInfo = {
                            name: target.targetName,
                            isActiveTarget: target === activeTarget,
                            toolchain: target.getToolchainName(),
                            device: target.getDeviceName(),
                            outputDirectory: target.getOutputDirectory(),
                            includePaths: target.getIncludePaths(),
                            defines: target.getUserDefines(),
                            downloadTool
                        };
                        if (includeFiles) {
                            targetInfo.groups = target.getFileGroups().map((group) => ({
                                name: group.label,
                                excludedFromBuild: group.excludedFromBuild,
                                files: group.sources.map((source) => ({
                                    path: source.file.path,
                                    includedInBuild: source.enable
                                }))
                            }));
                        }
                        targets.push(targetInfo);
                    }
                    result.push({
                        name: project.label,
                        projectPath: project.uvprjFile.path,
                        launcherPath: getExistingLauncherPath(project.uvprjFile.path),
                        isActiveProject: project === this.currentActiveProject,
                        activeTargetName: activeTarget?.targetName,
                        buildLogPath: node_path.join(project.vscodeDir.path, 'uv4.log'),
                        targets
                    });
                }
                return result;
            },
            resolveProjectTarget: async (projectQuery?: string, targetQuery?: string) => {
                const project = matchKeilProject(Array.from(this.prjList.values()), this.currentActiveProject, projectQuery);
                const target = matchKeilTarget(project.getTargets(), project.getActiveTarget(), project.label, targetQuery);
                const hasUvprojx = target instanceof ArmTarget && /\.uvprojx$/i.test(project.uvprjFile.path);
                const usbDevices = hasUvprojx ? await queryWindowsUsbDevices().catch(() => undefined) : undefined;
                const downloadTool = await this.getTargetDownloadInfo(project, target, usbDevices);
                return {
                    projectName: project.label,
                    projectPath: project.uvprjFile.path,
                    targetName: target.targetName,
                    buildLogPath: target.getBuildLogPath(),
                    downloadTool
                };
            },
            buildTarget: async (projectQuery, targetQuery, rebuild): Promise<KeilBuildRunResult> => {
                const project = matchKeilProject(Array.from(this.prjList.values()), this.currentActiveProject, projectQuery);
                const target = matchKeilTarget(project.getTargets(), project.getActiveTarget(), project.label, targetQuery);
                const mode = rebuild ? 'rebuild' : 'build';
                const logPath = target.getBuildLogPath();
                if (target.hasRunningTask()) {
                    return {
                        success: false, mode, projectName: project.label, projectPath: project.uvprjFile.path,
                        targetName: target.targetName, logPath, logUpdated: false,
                        errorMessage: `Keil 工程 ${project.label} 正在执行任务，请等待完成后重试。`
                    };
                }
                if (!await this.saveBuildInputs(target, rebuild ? '重新编译' : '编译')) {
                    return {
                        success: false, mode, projectName: project.label, projectPath: project.uvprjFile.path,
                        targetName: target.targetName, logPath, logUpdated: false,
                        errorMessage: '保存待编译文件或自动导入新增源文件未完成，已取消编译。'
                    };
                }
                const live = this.getLiveTarget(target);
                if (!live) {
                    return {
                        success: false, mode, projectName: project.label, projectPath: project.uvprjFile.path,
                        targetName: target.targetName, logPath, logUpdated: false,
                        errorMessage: '所选 Keil 工程或编译目标已关闭。'
                    };
                }
                const beforeStamp = live.getBuildLogStamp();
                const success = rebuild ? await live.rebuild() : await live.build();
                const logUpdated = !ProjectExplorer.sameLogStamp(beforeStamp, live.getBuildLogStamp());
                return {
                    success,
                    mode,
                    projectName: project.label,
                    projectPath: project.uvprjFile.path,
                    targetName: live.targetName,
                    logPath,
                    logUpdated,
                    errorMessage: success || logUpdated ? undefined : this.missingToolchainMessage(live)
                };
            },
            downloadTarget: async (projectQuery, targetQuery, options): Promise<KeilDownloadRunResult> => {
                const project = matchKeilProject(Array.from(this.prjList.values()), this.currentActiveProject, projectQuery);
                const target = matchKeilTarget(project.getTargets(), project.getActiveTarget(), project.label, targetQuery);
                const logPath = target.getBuildLogPath();
                if (target.hasRunningTask()) {
                    return {
                        success: false, projectName: project.label, projectPath: project.uvprjFile.path,
                        targetName: target.targetName, logPath, logUpdated: false,
                        errorMessage: `Keil 工程 ${project.label} 正在执行任务，请等待完成后重试。`
                    };
                }
                let buildSucceeded: boolean | undefined;
                let buildLogUpdated = false;
                if (options?.buildBeforeDownload || options?.rebuildBeforeDownload) {
                    const rebuild = !!options.rebuildBeforeDownload;
                    if (!await this.saveBuildInputs(target, rebuild ? '重新编译和下载' : '编译和下载')) {
                        return {
                            success: false, projectName: project.label, projectPath: project.uvprjFile.path,
                            targetName: target.targetName, logPath, logUpdated: false, buildSucceeded: false,
                            errorMessage: '保存文件或自动导入新增源文件未完成，已取消编译和下载。'
                        };
                    }
                    const compilingTarget = this.getLiveTarget(target);
                    if (!compilingTarget) {
                        return {
                            success: false, projectName: project.label, projectPath: project.uvprjFile.path,
                            targetName: target.targetName, logPath, logUpdated: false, buildSucceeded: false,
                            errorMessage: 'Keil 工程或编译目标已关闭。'
                        };
                    }
                    const beforeBuild = compilingTarget.getBuildLogStamp();
                    buildSucceeded = rebuild ? await compilingTarget.rebuild() : await compilingTarget.build();
                    buildLogUpdated = !ProjectExplorer.sameLogStamp(beforeBuild, compilingTarget.getBuildLogStamp());
                    if (!buildSucceeded) {
                        return {
                            success: false, projectName: project.label, projectPath: project.uvprjFile.path,
                            targetName: compilingTarget.targetName, logPath, logUpdated: buildLogUpdated,
                            buildSucceeded: false,
                            errorMessage: buildLogUpdated
                                ? '编译未成功，已取消下载。'
                                : (this.missingToolchainMessage(compilingTarget) || '编译未成功，已取消下载。')
                        };
                    }
                }
                const live = this.getLiveTarget(target);
                const ready = live ? await this.prepareDownload(live) : undefined;
                if (!ready) {
                    return {
                        success: false, projectName: project.label, projectPath: project.uvprjFile.path,
                        targetName: target.targetName, logPath, logUpdated: buildLogUpdated, buildSucceeded,
                        errorMessage: '下载前准备或自动识别下载工具失败，已取消下载。'
                    };
                }
                const beforeDownload = ready.getBuildLogStamp();
                const success = await ready.download();
                const logUpdated = !ProjectExplorer.sameLogStamp(beforeDownload, ready.getBuildLogStamp()) || buildLogUpdated;
                const downloadInfo = await this.getTargetDownloadInfo(project, ready);
                return {
                    success,
                    projectName: project.label,
                    projectPath: project.uvprjFile.path,
                    targetName: ready.targetName,
                    logPath,
                    logUpdated,
                    buildSucceeded,
                    driverLabel: downloadInfo?.driverLabel,
                    errorMessage: success || logUpdated ? undefined : this.missingToolchainMessage(ready)
                };
            },
            selectTargetAndTool: async (projectQuery?: string, targetQuery?: string, downloadTool?: string): Promise<KeilSelectTargetResult> => {
                const project = matchKeilProject(Array.from(this.prjList.values()), this.currentActiveProject, projectQuery);
                const target = matchKeilTarget(project.getTargets(), project.getActiveTarget(), project.label, targetQuery);
                this.setCurrentProject(project, target.targetName);
                if (downloadTool?.trim()) {
                    if (!(target instanceof ArmTarget) || !/\.uvprojx$/i.test(project.uvprjFile.path)) {
                        throw new Error('切换下载工具仅适用于 Keil MDK 的 .uvprojx 工程。');
                    }
                    if (target.hasRunningTask()) {
                        throw new Error('请在当前 Keil 任务结束后再切换下载工具。');
                    }
                    const request = downloadTool.trim();
                    const key = probeModeKey(project.uvprjFile.path, target.targetName);
                    if (/^(?:auto|自动|自动识别)$/i.test(request)) {
                        await this.serializeProjectEdit(project, async () => {
                            await this.context.workspaceState.update(key, true);
                        });
                        await this.syncProbe(target);
                    } else {
                        const config = await readKeilDownloadConfiguration(project.uvprjFile.path, target.targetName);
                        const uv4 = ResourceManager.getInstance().getArmUV4Path();
                        const drivers = await getInstalledDebugDrivers(uv4, config.cpuDll);
                        const lower = request.toLowerCase();
                        const matched = drivers.filter((driver) =>
                            driver.label.toLowerCase() === lower ||
                            driverKey(driver.dll) === driverKey(request) ||
                            driver.label.toLowerCase().includes(lower) ||
                            driver.dll.toLowerCase().includes(lower)
                        );
                        if (!matched.length) {
                            throw new Error(`找不到匹配的下载器 "${request}"。可用驱动：${drivers.map((item) => item.label).join(', ')}`);
                        }
                        const exact = matched.find((driver) =>
                            driver.label.toLowerCase() === lower || driverKey(driver.dll) === driverKey(request)
                        );
                        const chosen = exact || (matched.length === 1 ? matched[0] : undefined);
                        if (!chosen) {
                            throw new Error(`匹配到多个下载器 "${request}"：${matched.map((item) => item.label).join(', ')}`);
                        }
                        await this.serializeProjectEdit(project, async () => {
                            const live = project.getTargetByName(target.targetName);
                            if (this.prjList.get(project.prjID) !== project || !live) {
                                throw new Error('所选 Keil Target 已关闭。');
                            }
                            if (live.hasRunningTask()) {
                                throw new Error('请在当前 Keil 任务结束后切换下载工具。');
                            }
                            if (!await vscode.workspace.saveAll()) {
                                throw new Error('保存文件未完成，已取消切换下载工具。');
                            }
                            await setKeilDownloadDriver(project.uvprjFile.path, target.targetName, chosen.dll,
                                (device) => generateKeilDefaultOptions(uv4, device));
                            await this.context.workspaceState.update(key, false);
                        });
                    }
                    this.onDownloadToolChanged?.();
                }
                const usbDevices = target instanceof ArmTarget && /\.uvprojx$/i.test(project.uvprjFile.path)
                    ? await queryWindowsUsbDevices().catch(() => undefined)
                    : undefined;
                return {
                    projectName: project.label,
                    projectPath: project.uvprjFile.path,
                    targetName: target.targetName,
                    downloadTool: await this.getTargetDownloadInfo(project, target, usbDevices)
                };
            }
        };
    }

    private syncCppConfiguration(force: boolean) {
        const project = this.currentActiveProject;
        const target = project?.cppConfigReady ? project.getActiveTarget() : undefined;
        // Reload replaces Target objects. Source tree refreshes reuse them.
        if (!force && this.lastCppTarget === target) { return; }
        this.lastCppTarget = target;
        if (!project || !target) { this.cppSync.request(); return; }
        const uri = vscode.Uri.file(project.uvprjFile.path);
        const enabled = vscode.workspace.getConfiguration('KeilAssistant', uri)
            .get<boolean>('Project.AutoSelectCppConfiguration', true);
        this.cppSync.request(enabled
            ? { project: uri, name: target.cppConfigName, logger: project.logger } : undefined);
    }

    updateView(forceCppSelection = false) {
        this.syncCppConfiguration(forceCppSelection);
        this.viewEvent.fire(undefined);
    }

    //----------------------------------

    itemClickInfo: any = undefined;

    private async onItemClick(item: IView) {
        switch (item.contextVal) {
            case 'Source':
            case 'ProjectSource':
                {
                    const source = <Source>item;
                    const file = new File(node_path.normalize(source.file.path));

                    if (file.IsFile()) { // file exist, open it

                        let isPreview: boolean = true;

                        if (this.itemClickInfo &&
                            this.itemClickInfo.name === file.path &&
                            this.itemClickInfo.time + 260 > Date.now()) {
                            isPreview = false;
                        }

                        // reset prev click info
                        this.itemClickInfo = {
                            name: file.path,
                            time: Date.now()
                        };

                        vscode.window.showTextDocument(vscode.Uri.parse(file.ToUri()), { preview: isPreview });

                    } else {
                        vscode.window.showWarningMessage(`找不到文件：${source.file.path}`);
                    }
                }
                break;
            default:
                break;
        }
    }

    getTreeItem(element: IView): vscode.TreeItem | Thenable<vscode.TreeItem> {

        const res = new vscode.TreeItem(element.label);

        res.contextValue = element.contextVal;
        res.tooltip = element.tooltip;
        res.collapsibleState = element.getChildViews() === undefined ?
            vscode.TreeItemCollapsibleState.None : vscode.TreeItemCollapsibleState.Collapsed;

        if (element instanceof Source) {
            res.command = {
                title: element.label,
                command: this.ItemClickCommand,
                arguments: [element]
            };
        }

        if (element.icons) {
            const light = ResourceManager.getInstance().getIconByName(element.icons.light);
            const dark = ResourceManager.getInstance().getIconByName(element.icons.dark);
            if (light && dark) {
                res.iconPath = { light: vscode.Uri.file(light), dark: vscode.Uri.file(dark) };
            }
        }
        return res;
    }

    getChildren(element?: IView | undefined): vscode.ProviderResult<IView[]> {
        if (element === undefined) {
            return Array.from(this.prjList.values());
        } else {
            if (element instanceof FileGroup) {
                const target = this.prjList.get(element.prjID)?.getTargetByName(element.targetName);
                if (target && target.getFileGroups().includes(element)) {
                    target.updateSourceRefs(false, element);
                }
            }
            return element.getChildViews();
        }
    }
}
