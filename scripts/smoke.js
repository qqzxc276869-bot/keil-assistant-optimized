const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const EventEmitter = require('events');
const childProcess = require('child_process');
const originalSpawn = childProcess.spawn;
const extensionRoot = process.env.KEIL_ASSISTANT_EXTENSION_ROOT || path.resolve(__dirname, '..');

const scratchParent = path.resolve(__dirname, '..');
const testRoot = fs.mkdtempSync(path.join(scratchParent, '.keil-assistant-smoke-'));
const projectDir = path.join(testRoot, 'Projects', 'Board', 'MDK-ARM');
const projectPath = path.join(projectDir, 'Project.uvprojx');
fs.mkdirSync(projectDir, { recursive: true });
const existingStartupPath = path.join(projectDir, 'startup_stm32f103xe.s');
fs.writeFileSync(existingStartupPath, '; existing startup assembly\n');
fs.writeFileSync(projectPath, `<?xml version="1.0" encoding="UTF-8"?>
<Project><SchemaVersion>2.1</SchemaVersion><Targets><Target>
<TargetName>Target 1</TargetName>
<TargetOption><TargetCommonOption><OutputDirectory>Objects</OutputDirectory></TargetCommonOption>
<TargetArmAds><Cads><VariousControls><IncludePath marker="keep">../../../../Drivers/Include</IncludePath>
<Define marker="keep">USE_HAL_DRIVER,STM32F103xE</Define></VariousControls></Cads></TargetArmAds></TargetOption>
<Groups><Group><GroupName>Application</GroupName><Files><File>
<FileName>main.c</FileName><FilePath>../../../Core/Src/main.c</FilePath>
</File><File><FileName>startup_stm32f103xe.s</FileName><FileType>2</FileType>
<FilePath>startup_stm32f103xe.s</FilePath></File></Files></Group></Groups></Target></Targets></Project>`);

const commands = new Map();
const state = new Map();
const globalState = new Map();
const events = [];
const contextKeys = new Map();
const cppSelections = [];
const configurationListeners = new Set();
let activeCppName = 'Win32';
let ignoreNextCppSelection = true;
let autoSelectCpp = true;
const openFolderCalls = [];
let closedActiveEditorCount = 0;
let mdkExePath = process.execPath;
let provider;
let latestTask;
let latestProcess;
let dialogSelection;
let dialogSelections;
let lastOpenDialogOptions;
let quickPickSelection;
let taskStartError;
let autoAddEnabled = true;
let autoCreateLauncherEnabled = true;
let saveAllResult = true;
const taskEndListeners = new Set();
const taskProcessEndListeners = new Set();
const statusItems = [];
const progressRuns = [];
const createFileListeners = new Set();
const externalCreateListeners = new Set();
const saveDocumentListeners = new Set();
const openDocumentListeners = new Set();
const activeEditorChangeListeners = new Set();
const renameFileListeners = new Set();
const deleteFileListeners = new Set();
const registeredLanguageTools = new Map();
const outputLines = [];
const diagnosticCollections = new Map();
childProcess.spawn = (executable, args, options) => {
    const handle = new EventEmitter();
    handle.stdout = new EventEmitter();
    handle.stderr = new EventEmitter();
    latestProcess = { executable, args, options, handle };
    events.push('process');
    return handle;
};
const finishTask = (task = latestTask, exitCode = 0) => {
    for (const listener of Array.from(taskProcessEndListeners)) {
        listener({ execution: { task }, exitCode });
    }
    for (const listener of Array.from(taskEndListeners)) { listener({ execution: { task } }); }
};
const folder = { name: 'outer', uri: { fsPath: testRoot } };
const vscode = {
    extensions: { getExtension: id => id === 'ms-vscode.cpptools' ? { isActive: true } : undefined },
    Uri: { file: (filePath) => ({ scheme: 'file', fsPath: filePath }) },
    Range: class {
        constructor(line, character) { this.start = { line, character }; }
    },
    Diagnostic: class {
        constructor(range, message, severity) { Object.assign(this, { range, message, severity }); }
    },
    DiagnosticSeverity: { Error: 0, Warning: 1 },
    languages: {
        createDiagnosticCollection: (name) => ({
            clear: () => diagnosticCollections.delete(name),
            set: (entries) => diagnosticCollections.set(name, entries),
            dispose: () => diagnosticCollections.delete(name)
        })
    },
    EventEmitter: class {
        constructor() {
            this.listeners = new Set();
            this.event = (listener) => {
                this.listeners.add(listener);
                return { dispose: () => this.listeners.delete(listener) };
            };
        }
        fire(value) { for (const listener of this.listeners) { listener(value); } }
    },
    commands: {
        getCommands: async () => ['C_Cpp.ConfigurationSelect', 'cpptools.activeConfigName'],
        registerCommand: (name, callback) => { commands.set(name, callback); return { dispose() {} }; },
        executeCommand: (name, key, value) => {
            if (name === 'cpptools.activeConfigName') { return activeCppName; }
            if (name === 'C_Cpp.ConfigurationSelect') {
                cppSelections.push(key);
                if (!ignoreNextCppSelection) { activeCppName = key; }
                ignoreNextCppSelection = false;
                return;
            }
            events.push('command:' + name);
            if (name === 'setContext') { contextKeys.set(key, value); }
            if (name === 'vscode.openFolder') { openFolderCalls.push({ uri: key, newWindow: !!value }); }
            if (name === 'workbench.action.closeActiveEditor') { closedActiveEditorCount++; }
        }
    },
    workspace: {
        onDidChangeConfiguration: listener => {
            configurationListeners.add(listener);
            return { dispose: () => configurationListeners.delete(listener) };
        },
        workspaceFolders: [folder],
        getWorkspaceFolder: (uri) => uri.fsPath.startsWith(testRoot + path.sep) ? folder : undefined,
        findFiles: async () => [{ fsPath: projectPath }],
        getConfiguration: () => ({ inspect: () => undefined, get: (name) => {
            if (name === 'MDK.Uv4Path') { return mdkExePath; }
            if (name === 'Project.ExcludeList' || name === 'Project.FileLocationList') { return []; }
            if (name === 'Project.AutoAddNewFiles') { return autoAddEnabled; }
            if (name === 'Project.AutoCreateLauncher') { return autoCreateLauncherEnabled; }
            if (name === 'Project.AutoSelectCppConfiguration') { return autoSelectCpp; }
            return undefined;
        } }),
        onDidCreateFiles: (listener) => {
            createFileListeners.add(listener);
            return { dispose: () => createFileListeners.delete(listener) };
        },
        createFileSystemWatcher: () => ({
            onDidCreate: (listener) => {
                externalCreateListeners.add(listener);
                return { dispose: () => externalCreateListeners.delete(listener) };
            },
            dispose() {}
        }),
        onDidSaveTextDocument: (listener) => {
            saveDocumentListeners.add(listener);
            return { dispose: () => saveDocumentListeners.delete(listener) };
        },
        onDidOpenTextDocument: (listener) => {
            openDocumentListeners.add(listener);
            return { dispose: () => openDocumentListeners.delete(listener) };
        },
        onDidRenameFiles: (listener) => {
            renameFileListeners.add(listener);
            return { dispose: () => renameFileListeners.delete(listener) };
        },
        onDidDeleteFiles: (listener) => {
            deleteFileListeners.add(listener);
            return { dispose: () => deleteFileListeners.delete(listener) };
        },
        saveAll: async () => { events.push('save'); return saveAllResult; }
    },
    window: {
        activeTextEditor: undefined,
        onDidChangeActiveTextEditor: (listener) => {
            activeEditorChangeListeners.add(listener);
            return { dispose: () => activeEditorChangeListeners.delete(listener) };
        },
        withProgress: (options, task) => {
            const run = { options, reports: [], active: true };
            progressRuns.push(run);
            const progress = { report: (value) => run.reports.push(value) };
            try { return Promise.resolve(task(progress, {})).finally(() => { run.active = false; }); }
            catch (error) { run.active = false; return Promise.reject(error); }
        },
        createStatusBarItem: (_alignment, priority) => {
            const item = { priority, visible: false, show() { this.visible = true; },
                hide() { this.visible = false; }, dispose() {} };
            statusItems.push(item);
            return item;
        },
        registerTreeDataProvider: (_name, treeProvider) => { provider = treeProvider; return { dispose() {} }; },
        showOpenDialog: async (options) => {
            lastOpenDialogOptions = options;
            return dialogSelections || (dialogSelection ? [dialogSelection] : undefined);
        },
        showQuickPick: async (items, options) => {
            events.push('quickPick');
            if (options?.canPickMany) { return items.filter(quickPickSelection || (() => true)); }
            return quickPickSelection ? items.find(quickPickSelection) : items[0];
        },
        showInputBox: async () => 'Board & IO',
        showErrorMessage: (message) => { events.push(`error:${message}`); },
        showWarningMessage: (message, ...options) => {
            events.push(`warning:${message}`);
            return options.find((option) => typeof option === 'string' && /remove|删除分组/i.test(option));
        },
        showInformationMessage: (message) => { events.push(`info:${message}`); },
        setStatusBarMessage: (message, timeout) => {
            events.push(`status:${message}:${timeout}`);
            return { dispose() {} };
        },
        createOutputChannel: () => ({
            append: (text) => outputLines.push(text),
            appendLine: (text) => outputLines.push(`${text}\n`),
            show() {}
        }),
        terminals: [],
        createTerminal: (options) => {
            const terminal = { name: options.name, show() {}, sendText() {}, hide() {}, dispose() {} };
            vscode.window.terminals.push(terminal);
            return terminal;
        }
    },
    env: { shell: 'powershell.exe', clipboard: { writeText() {} } },
    MarkdownString: class {
        constructor(value) { this.value = value; }
    },
    LanguageModelTextPart: class {
        constructor(value) { this.value = value; }
    },
    LanguageModelToolResult: class {
        constructor(content) { this.content = content; }
    },
    lm: {
        registerTool: (name, tool) => {
            registeredLanguageTools.set(name, tool);
            return { dispose() {} };
        }
    },
    Task: class {
        constructor(definition, _scope, name) { this.definition = definition; this.name = name; }
    },
    TaskScope: { Global: 1 },
    StatusBarAlignment: { Left: 1 },
    ProgressLocation: { Notification: 15, Window: 10 },
    ProcessExecution: class {
        constructor(executable, args, options) { this.executable = executable; this.args = args; this.options = options; }
    },
    tasks: {
        onDidEndTaskProcess: (listener) => {
            taskProcessEndListeners.add(listener);
            return { dispose: () => taskProcessEndListeners.delete(listener) };
        },
        onDidEndTask: (listener) => {
            taskEndListeners.add(listener);
            return { dispose: () => taskEndListeners.delete(listener) };
        },
        executeTask: async (task) => {
            events.push('task');
            latestTask = task;
            if (taskStartError) {
                const error = taskStartError;
                taskStartError = undefined;
                throw error;
            }
            return { task };
        }
    }
};

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, parent, isMain);
};

async function fireCreated(...filePaths) {
    const event = { files: filePaths.map(vscode.Uri.file) };
    await Promise.all(Array.from(createFileListeners, (listener) => listener(event)));
}

async function fireExternalCreated(...filePaths) {
    await Promise.all(filePaths.flatMap((filePath) => Array.from(externalCreateListeners,
        (listener) => listener(vscode.Uri.file(filePath)))));
}

async function fireSaved(filePath, isDirty = false) {
    const document = { uri: vscode.Uri.file(filePath), fileName: filePath, isDirty, isUntitled: false };
    await Promise.all(Array.from(saveDocumentListeners, (listener) => listener(document)));
}

async function fireRenamed(oldPath, newPath) {
    const event = { files: [{ oldUri: vscode.Uri.file(oldPath), newUri: vscode.Uri.file(newPath) }] };
    await Promise.all(Array.from(renameFileListeners, (listener) => listener(event)));
}

async function fireDeleted(filePath) {
    const event = { files: [vscode.Uri.file(filePath)] };
    await Promise.all(Array.from(deleteFileListeners, (listener) => listener(event)));
}

async function waitForReference(fileName) {
    for (let attempt = 0; attempt < 100; attempt++) {
        const inXml = fs.readFileSync(projectPath, 'utf8').includes(`<FileName>${fileName}</FileName>`);
        const project = provider?.getChildren().find((item) => item.uvprjFile.path === projectPath);
        const target = project && provider.getChildren(project)[0];
        const inTree = target && provider.getChildren(target).some((group) =>
            provider.getChildren(group).some((source) => source.label === fileName));
        if (inXml && inTree) { return; }
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`Automatic addition did not add and display ${fileName}; XML=${referenceCount(fileName)}, ` +
        `errors=${events.filter((value) => value.startsWith('error:') || value.startsWith('warning:')).slice(-5).join(' | ')}`);
}

function referenceCount(fileName) {
    return fs.readFileSync(projectPath, 'utf8').split(`<FileName>${fileName}</FileName>`).length - 1;
}

async function groupForFile(fileName) {
    const xml = await require('xml2js').parseStringPromise(fs.readFileSync(projectPath, 'utf8'),
        { explicitArray: false });
    const targets = [].concat(xml.Project.Targets.Target || []);
    for (const target of targets) {
        for (const group of [].concat(target.Groups?.Group || [])) {
            for (const file of [].concat(group.Files?.File || [])) {
                if (file.FileName === fileName) { return group.GroupName; }
            }
        }
    }
    return undefined;
}

async function fireActiveEditorChanged(filePath) {
    const text = fs.readFileSync(filePath, 'utf8');
    const document = { uri: vscode.Uri.file(filePath), fileName: filePath, getText: () => text };
    vscode.window.activeTextEditor = { document };
    await Promise.all(Array.from(activeEditorChangeListeners, (listener) => listener(vscode.window.activeTextEditor)));
}

async function testLanguageModelTools(workspaceRoot) {
    for (const toolName of ['keil_get_project_info', 'keil_build', 'keil_download', 'keil_get_build_log', 'keil_select_target']) {
        assert.ok(registeredLanguageTools.has(toolName), `Copilot tool ${toolName} should be registered`);
    }
    const base = path.join(workspaceRoot, 'CopilotTools');
    const install = path.join(base, 'Keil');
    const uv4 = path.join(install, 'UV4', 'UV4.exe');
    const stLinkDll = 'STLink\\ST-LINKIII-KEIL_SWO.dll';
    const jLinkDll = 'Segger\\JL2CM3.dll';
    for (const file of [uv4, path.join(install, 'ARM', ...stLinkDll.split('\\')),
        path.join(install, 'ARM', ...jLinkDll.split('\\'))]) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '');
    }
    fs.writeFileSync(path.join(install, 'TOOLS.INI'), [
        '[ARM]', 'CPUDLL0=SARMCM3.DLL(TDRV0,TDRV1)',
        'TDRV0=' + stLinkDll + '("ST-Link Debugger")', 'TDRV1=' + jLinkDll + '("J-LINK / J-TRACE Cortex")'
    ].join('\r\n'));

    const fixture = path.join(base, 'CopilotApp.uvprojx');
    const options = path.join(base, 'CopilotApp.uvoptx');
    const mainC = path.join(base, 'User', 'main.c');
    fs.mkdirSync(path.dirname(mainC), { recursive: true });
    fs.writeFileSync(mainC, 'int main(void) { return 0; }\n');
    const targetNode = (name) => '<Target><TargetName>' + name + '</TargetName><TargetOption>' +
        '<TargetCommonOption><Device>STM32F103C8</Device><OutputDirectory>Objects</OutputDirectory></TargetCommonOption>' +
        '<DllOption><TargetDllName>SARMCM3.DLL</TargetDllName></DllOption>' +
        '<TargetArmAds><Cads><VariousControls><IncludePath>User</IncludePath><Define>STM32F10X_MD,USE_STDPERIPH_DRIVER</Define></VariousControls></Cads></TargetArmAds>' +
        '<Utilities><Flash1><UseTargetDll>1</UseTargetDll><UseExternalTool>0</UseExternalTool></Flash1>' +
        '<bUseTDR>1</bUseTDR><Flash2>' + stLinkDll + '</Flash2></Utilities></TargetOption>' +
        '<Groups><Group><GroupName>User</GroupName><Files><File><FileName>main.c</FileName><FileType>1</FileType><FilePath>User/main.c</FilePath></File></Files></Group></Groups></Target>';
    fs.writeFileSync(fixture, '<Project><Targets>' + targetNode('Debug') + targetNode('Release') + '</Targets></Project>');
    const optTarget = (name) => '<Target><TargetName>' + name + '</TargetName><TargetOption>' +
        '<DebugOpt><pMon>' + stLinkDll + '</pMon></DebugOpt></TargetOption></Target>';
    fs.writeFileSync(options, '<ProjectOpt>' + optTarget('Debug') + optTarget('Release') + '</ProjectOpt>');

    const previousUv4 = mdkExePath;
    const toolsModule = require(path.join(extensionRoot, 'dist', 'src', 'KeilDownloadTools'));
    const enumerate = toolsModule.queryWindowsUsbDevices;
    toolsModule.queryWindowsUsbDevices = async () => [{ id: 'USB\\VID_0483&PID_3748\\test', name: 'ST-Link', problem: 0 }];
    mdkExePath = uv4;
    let opened;
    try {
        opened = await provider.openProject(fixture);
        await commands.get('project.active')(opened);

        const infoTool = registeredLanguageTools.get('keil_get_project_info');
        const infoRes = await infoTool.invoke({ input: { project: 'CopilotApp' } });
        const infoPayload = JSON.parse(infoRes.content[0].value);
        assert.strictEqual(infoPayload.loadedProjectCount, 1);
        assert.strictEqual(infoPayload.projects[0].targets[0].device, 'STM32F103C8');
        assert.deepStrictEqual(infoPayload.projects[0].targets[0].defines, ['STM32F10X_MD', 'USE_STDPERIPH_DRIVER']);
        assert.strictEqual(infoPayload.projects[0].targets[0].groups[0].files[0].path, path.resolve(mainC));
        assert.strictEqual(infoPayload.projects[0].targets[0].downloadTool.driverLabel, 'ST-Link');

        const selectTool = registeredLanguageTools.get('keil_select_target');
        const selectRes = await selectTool.invoke({ input: { project: 'CopilotApp', target: 'Release', downloadTool: 'J-Link' } });
        const selectPayload = JSON.parse(selectRes.content[0].value);
        assert.strictEqual(selectPayload.targetName, 'Release');
        assert.strictEqual(selectPayload.downloadTool.driverLabel, 'J-Link');
        assert.ok(fs.readFileSync(options, 'utf8').includes('<pMon>' + jLinkDll + '</pMon>'));

        const buildTool = registeredLanguageTools.get('keil_build');
        const logPath = path.join(base, '.vscode', 'uv4.log');
        const beforeFailTasks = events.filter((value) => value === 'task').length;
        const failBuildPromise = buildTool.invoke({ input: { project: 'CopilotApp', target: 'Release' } });
        for (let i = 0; i < 40 && events.filter((value) => value === 'task').length === beforeFailTasks; i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        fs.writeFileSync(logPath, 'User\\main.c(5): error:  #20: identifier "bad_sym" is undefined\n');
        finishTask(latestTask, 1);
        const failBuildPayload = JSON.parse((await failBuildPromise).content[0].value);
        assert.strictEqual(failBuildPayload.success, false);
        assert.strictEqual(failBuildPayload.errorCount, 1);
        assert.strictEqual(failBuildPayload.diagnostics[0].file, path.resolve(mainC));

        const downloadTool = registeredLanguageTools.get('keil_download');
        const dlPrep = await downloadTool.prepareInvocation({ input: { project: 'CopilotApp', buildBeforeDownload: true } });
        assert.ok(dlPrep.confirmationMessages && dlPrep.confirmationMessages.title.includes('确认'));
        const beforeDlTasks = events.filter((value) => value === 'task').length;
        const dlPromise = downloadTool.invoke({ input: { project: 'CopilotApp', buildBeforeDownload: true } });
        for (let i = 0; i < 40 && events.filter((value) => value === 'task').length === beforeDlTasks; i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        fs.writeFileSync(logPath, '0 Error(s), 0 Warning(s).\n');
        finishTask(latestTask, 0);
        const afterBuildTasks = events.filter((value) => value === 'task').length;
        for (let i = 0; i < 40 && events.filter((value) => value === 'task').length === afterBuildTasks; i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        fs.writeFileSync(logPath, 'Erase Done.\nProgramming Done.\nVerify OK.\n');
        finishTask(latestTask, 0);
        const dlPayload = JSON.parse((await dlPromise).content[0].value);
        assert.strictEqual(dlPayload.success, true);
        assert.strictEqual(dlPayload.buildSucceeded, true);
        assert.strictEqual(dlPayload.stages.verifyOk, true);

        const logTool = registeredLanguageTools.get('keil_get_build_log');
        const logPayload = JSON.parse((await logTool.invoke({ input: { project: 'CopilotApp' } })).content[0].value);
        assert.strictEqual(logPayload.exists, true);
        assert.ok(logPayload.log.includes('Verify OK.'));
    } finally {
        toolsModule.queryWindowsUsbDevices = enumerate;
        mdkExePath = previousUv4;
        if (opened) { await commands.get('project.close')(opened); }
    }
}

async function testWorkspaceLauncher(workspaceRoot) {
    const launcherDir = path.join(workspaceRoot, 'LauncherBoard');
    const launcherProjectA = path.join(launcherDir, 'AppA.uvprojx');
    const launcherProjectB = path.join(launcherDir, 'AppB.uvprojx');
    const launcherFileA = path.join(launcherDir, 'AppA.keilvscode');
    const launcherFileB = path.join(launcherDir, 'AppB.keilvscode');
    const xml = '<Project><Targets><Target><TargetName>Target 1</TargetName>' +
        '<TargetOption><TargetArmAds><Cads/></TargetArmAds></TargetOption></Target></Targets></Project>';
    fs.mkdirSync(launcherDir, { recursive: true });
    fs.writeFileSync(launcherProjectA, xml);
    fs.writeFileSync(launcherProjectB, xml);

    const previousFolders = vscode.workspace.workspaceFolders;
    const previousGetFolder = vscode.workspace.getWorkspaceFolder;
    const previousFindFiles = vscode.workspace.findFiles;
    const freshSubscriptions = [];
    const openedProviders = [provider];
    try {
        for (const existing of provider.getChildren()) { await commands.get('project.close')(existing); }
        // 1. Auto-creation disabled skips automatic launcher generation; manual command still creates it.
        autoCreateLauncherEnabled = false;
        vscode.workspace.workspaceFolders = [{ name: 'LauncherBoard', uri: vscode.Uri.file(launcherDir) }];
        vscode.workspace.getWorkspaceFolder = (uri) => uri.fsPath.startsWith(launcherDir + path.sep) ||
            uri.fsPath === launcherDir ? vscode.workspace.workspaceFolders[0] : undefined;
        vscode.workspace.findFiles = async () => [vscode.Uri.file(launcherProjectA), vscode.Uri.file(launcherProjectB)];

        dialogSelection = vscode.Uri.file(launcherProjectA);
        await commands.get('explorer.open')();
        assert.ok(!fs.existsSync(launcherFileA), 'disabled AutoCreateLauncher should not create .keilvscode automatically');

        const loadedA = provider.getChildren().find((item) => item.uvprjFile.path === launcherProjectA);
        assert.ok(loadedA, 'AppA should be loaded in the project tree');
        await commands.get('project.createLauncher')(loadedA);
        assert.ok(fs.existsSync(launcherFileA), 'manual createLauncher command should create .keilvscode');
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(launcherFileA, 'utf8')), {
            version: 1,
            folder: '.',
            project: 'AppA.uvprojx'
        });

        // 2. Auto-creation enabled generates sibling .keilvscode on load.
        autoCreateLauncherEnabled = true;
        dialogSelection = vscode.Uri.file(launcherProjectB);
        await commands.get('explorer.open')();
        assert.ok(fs.existsSync(launcherFileB), 'enabled AutoCreateLauncher should create .keilvscode on open');
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(launcherFileB, 'utf8')), {
            version: 1,
            folder: '.',
            project: 'AppB.uvprojx'
        });

        // 3. Clicking .keilvscode inside the already-open workspace loads/focuses its project without reloading window.
        await commands.get('project.close')(loadedA);
        await commands.get('project.close')(provider.getChildren().find((item) => item.uvprjFile.path === launcherProjectB));
        const openCallsBeforeInWorkspace = openFolderCalls.length;
        const closedBeforeInWorkspace = closedActiveEditorCount;
        await fireActiveEditorChanged(launcherFileB);
        for (let i = 0; i < 100 && !provider.getChildren().some((item) => item.uvprjFile.path === launcherProjectB); i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.strictEqual(openFolderCalls.length, openCallsBeforeInWorkspace,
            'opening .keilvscode inside its own workspace must not reload the window');
        assert.strictEqual(closedActiveEditorCount, closedBeforeInWorkspace);
        assert.ok(provider.getChildren().some((item) => item.uvprjFile.path === launcherProjectB),
            'opening .keilvscode inside current workspace should open its Keil project');
        await commands.get('project.close')(provider.getChildren().find((item) => item.uvprjFile.path === launcherProjectB));

        // 4. Double-clicking external .keilvscode when another workspace is open opens a new window.
        const otherDir = path.join(workspaceRoot, 'OtherWorkspace');
        fs.mkdirSync(otherDir, { recursive: true });
        vscode.workspace.workspaceFolders = [{ name: 'OtherWorkspace', uri: vscode.Uri.file(otherDir) }];
        vscode.workspace.getWorkspaceFolder = () => undefined;
        await fireActiveEditorChanged(launcherFileA);
        for (let i = 0; i < 100 && openFolderCalls.length === openCallsBeforeInWorkspace; i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.strictEqual(closedActiveEditorCount, closedBeforeInWorkspace + 1);
        assert.strictEqual(openFolderCalls[openFolderCalls.length - 1].uri.fsPath, path.resolve(launcherDir));
        assert.strictEqual(openFolderCalls[openFolderCalls.length - 1].newWindow, true);
        assert.strictEqual(globalState.get('KeilAssistant.PendingLauncherProject').projectPath, path.resolve(launcherProjectA));

        // 5. Double-clicking .keilvscode when no workspace is open reuses the current window.
        const openCallsBeforeEmptyWindow = openFolderCalls.length;
        vscode.workspace.workspaceFolders = [];
        await fireActiveEditorChanged(launcherFileB);
        for (let i = 0; i < 100 && openFolderCalls.length === openCallsBeforeEmptyWindow; i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.strictEqual(closedActiveEditorCount, closedBeforeInWorkspace + 2);
        assert.strictEqual(openFolderCalls[openFolderCalls.length - 1].uri.fsPath, path.resolve(launcherDir));
        assert.strictEqual(openFolderCalls[openFolderCalls.length - 1].newWindow, false);

        // 6. Newly opened window reads PendingLauncherProject and loads AppB without prompting across AppA & AppB.
        const quickPicksBeforeRestore = events.filter((value) => value === 'quickPick').length;
        state.clear();
        statusItems.length = 0;
        const freshExtension = require(path.join(extensionRoot, 'dist', 'src', 'extension'));
        vscode.window.activeTextEditor = undefined;
        vscode.workspace.workspaceFolders = [{ name: 'LauncherBoard', uri: vscode.Uri.file(launcherDir) }];
        vscode.workspace.getWorkspaceFolder = (uri) => uri.fsPath.startsWith(launcherDir + path.sep) ||
            uri.fsPath === launcherDir ? vscode.workspace.workspaceFolders[0] : undefined;
        freshExtension.activate({
            extensionPath: extensionRoot,
            subscriptions: freshSubscriptions,
            workspaceState: {
                get: (key, fallback) => state.has(key) ? state.get(key) : fallback,
                update: async (key, value) => { state.set(key, value); }
            },
            globalState: {
                get: (key, fallback) => globalState.has(key) ? globalState.get(key) : fallback,
                update: async (key, value) => {
                    if (value === undefined) { globalState.delete(key); }
                    else { globalState.set(key, value); }
                }
            }
        });
        openedProviders.push(provider);
        for (let i = 0; i < 100 && !provider.getChildren().some((item) => item.uvprjFile.path === launcherProjectB); i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.ok(provider.getChildren().some((item) => item.uvprjFile.path === launcherProjectB),
            'pending launcher project should open automatically in the reopened workspace');
        assert.strictEqual(events.filter((value) => value === 'quickPick').length, quickPicksBeforeRestore,
            'pending launcher should select its target project without showing QuickPick');
        assert.strictEqual(globalState.get('KeilAssistant.PendingLauncherProject'), undefined);
    } finally {
        for (const p of openedProviders) {
            for (const project of p?.getChildren() || []) { project.close(); }
        }
        for (const sub of freshSubscriptions) { sub?.dispose?.(); }
        autoCreateLauncherEnabled = true;
        vscode.window.activeTextEditor = undefined;
        vscode.workspace.workspaceFolders = previousFolders;
        vscode.workspace.getWorkspaceFolder = previousGetFolder;
        vscode.workspace.findFiles = previousFindFiles;
    }
}

async function testProjectOwnershipAndRestore() {
    const root = path.join(testRoot, 'Workspace');
    const workspace = { name: 'Workspace', uri: vscode.Uri.file(root) };
    vscode.workspace.workspaceFolders = [workspace];
    vscode.workspace.getWorkspaceFolder = (uri) =>
        uri.fsPath === root || uri.fsPath.startsWith(root + path.sep) ? workspace : undefined;
    const a = path.join(root, 'A', 'USER', 'Template.uvprojx');
    const b = path.join(root, 'B', 'USER', 'Template.uvprojx');
    const drivers = path.join(root, 'A', 'DRIVERS');
    const foreignDrivers = path.join(root, 'B', 'DRIVERS');
    for (const dir of [path.dirname(a), path.dirname(b), drivers, foreignDrivers]) {
        fs.mkdirSync(dir, { recursive: true });
    }
    const sensor = path.join(drivers, 'sensor.c');
    fs.writeFileSync(sensor, '');
    const source = '<File><FileName>sensor.c</FileName><FileType>1</FileType>' +
        '<FilePath>../DRIVERS/sensor.c</FilePath></File>';
    const targetXml = (name, files) => '<Target><TargetName>' + name + '</TargetName>' +
        '<TargetOption><TargetCommonOption/><TargetArmAds><Cads/></TargetArmAds></TargetOption>' +
        '<Groups><Group><GroupName>DRIVERS</GroupName><Files>' + files + '</Files></Group></Groups></Target>';
    const projectXml = (...targets) => '<Project><Targets>' + targets.join('') + '</Targets></Project>';
    const shared = path.join(root, 'Shared');
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, 'common.c'), '');
    const common = '<File><FileName>common.c</FileName><FileType>1</FileType><FilePath>../../Shared/common.c</FilePath></File>';
    const initial = projectXml(targetXml('Debug', source + common)).replace('<Cads/>',
        '<Cads><VariousControls><IncludePath>../../B/DRIVERS</IncludePath></VariousControls></Cads>');
    fs.writeFileSync(a, initial);
    fs.writeFileSync(b, projectXml(targetXml('Debug', '')));
    state.clear();
    vscode.workspace.findFiles = async () => [a, b].map(vscode.Uri.file);
    quickPickSelection = (item) => item.projectPath === a;
    await provider.loadWorkspace();
    assert.deepStrictEqual(provider.getChildren().map((project) => project.uvprjFile.path), [a]);
    const selectedProjects = state.get('KeilAssistant.SelectedProjects');
    await commands.get('project.close')();
    state.set('KeilAssistant.SelectedProjects', selectedProjects);
    await provider.loadWorkspace();
    assert.deepStrictEqual(provider.getChildren().map((project) => project.uvprjFile.path), [a],
        'restoring A must keep the unselected B closed');
    assert.deepStrictEqual(state.get('KeilAssistant.SelectedProjects'), [a]);

    // A includes B's directory. Automatic imports still respect the closed project.
    fs.writeFileSync(path.join(foreignDrivers, 'keyboard.c'), '');
    fs.writeFileSync(path.join(foreignDrivers, 'mouse.c'), '');
    quickPickSelection = () => false;
    const picks = events.filter((value) => value === 'quickPick').length;
    await fireExternalCreated(foreignDrivers, path.join(foreignDrivers, 'keyboard.c'));
    assert.strictEqual(events.filter((value) => value === 'quickPick').length, picks);
    assert.strictEqual(fs.readFileSync(a, 'utf8'), initial);
    await commands.get('project.syncFolder')(vscode.Uri.file(foreignDrivers));
    assert.strictEqual(events.filter((value) => value === 'quickPick').length, picks + 1);
    assert.strictEqual(fs.readFileSync(a, 'utf8'), initial);
    quickPickSelection = (item) => item.projectPath === b;
    await commands.get('explorer.discover')();
    assert.deepStrictEqual(provider.getChildren().map((project) => project.uvprjFile.path), [a, b]);
    await fireExternalCreated(foreignDrivers);
    assert.ok(fs.readFileSync(b, 'utf8').includes('<FileName>keyboard.c</FileName>'));
    assert.strictEqual(fs.readFileSync(a, 'utf8'), initial);

    // Shared/common.c broadens A's header search to the workspace. B's header requires a choice.
    const foreignHeader = path.join(root, 'B', 'Inc', 'only_on_board_b.h');
    fs.mkdirSync(path.dirname(foreignHeader));
    fs.writeFileSync(foreignHeader, '#define BOARD_B 1\n');
    const projectA = provider.getChildren()[0];
    quickPickSelection = () => false;
    const beforeRepair = events.filter((e) => e === 'quickPick').length;
    const build = projectA.getActiveTarget().build();
    fs.writeFileSync(path.join(path.dirname(a), '.vscode', 'uv4.log'),
        'main.c(1): error:  #5: cannot open source input file "only_on_board_b.h": No such file or directory\n');
    finishTask(latestTask, 1);
    assert.strictEqual(await build, false);
    assert.strictEqual(events.filter((value) => value === 'quickPick').length, beforeRepair + 1);
    assert.strictEqual(fs.readFileSync(a, 'utf8'), initial);

    // The same watcher batch includes a valid A import and a B edit that fails.
    const projectB = provider.getChildren()[1];
    const bXml = fs.readFileSync(b, 'utf8');
    fs.writeFileSync(b, '<?xml version="1.0" encoding="windows-1252"?>' + bXml);
    await projectB.reload();
    const good = path.join(drivers, 'for_a.c');
    const bad = path.join(foreignDrivers, 'for_b.c');
    for (const file of [good, bad]) { fs.writeFileSync(file, ''); }
    const taskCount = events.filter((e) => e === 'task').length;
    const batch = fireExternalCreated(good, bad);
    await commands.get('project.build')(projectA);
    assert.strictEqual(events.filter((e) => e === 'task').length, taskCount + 1);
    assert.ok(fs.readFileSync(a, 'utf8').includes('<FileName>for_a.c</FileName>'));
    finishTask();
    await batch;
    assert.ok(events.some((e) => e.includes('无法自动将 for_b.c')));
    fs.unlinkSync(good);
    fs.writeFileSync(b, bXml);
    await projectB.reload();

    // B's unresolved group picker must not stall an unambiguous A import or A's build.
    const other = '<Group><GroupName>Other</GroupName><Files><File><FileName>base.c</FileName>' +
        '<FileType>1</FileType><FilePath>../DRIVERS/base.c</FilePath></File></Files></Group>';
    fs.writeFileSync(b, bXml.replace('</Groups>', other + '</Groups>'));
    await projectB.reload();
    const oldPicker = vscode.window.showQuickPick;
    const alongside = path.join(drivers, 'alongside.c');
    let showPicker, dismiss;
    const visible = new Promise(resolve => { showPicker = resolve; });
    const answer = new Promise(resolve => { dismiss = resolve; });
    vscode.window.showQuickPick = () => { showPicker(); return answer; };
    try {
        const waiting = fireExternalCreated(bad);
        await visible;
        fs.writeFileSync(alongside, '');
        const own = fireExternalCreated(alongside);
        const count = events.filter(e => e === 'task').length;
        const building = commands.get('project.build')(projectA);
        for (let i = 0; i < 150 && events.filter(e => e === 'task').length === count; i++) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.strictEqual(events.filter(e => e === 'task').length, count + 1);
        assert.ok(fs.readFileSync(a, 'utf8').includes('<FileName>alongside.c</FileName>'));
        finishTask();
        dismiss(undefined);
        await Promise.all([waiting, own, building]);
    } finally {
        dismiss(undefined);
        vscode.window.showQuickPick = oldPicker;
    }
    fs.unlinkSync(alongside);

    fs.writeFileSync(a, projectXml(targetXml('Debug', source), targetXml('Release', '')));
    const project = provider.getChildren()[0];
    await project.reload();
    const directoryKey = process.platform === 'win32' ? drivers.toLowerCase() : drivers;
    state.set('KeilAssistant.AutoAdd.DirectoryMappings', {
        [directoryKey]: { projectPath: a, targetName: 'Release', groupName: 'DRIVERS' }
    });
    for (let i = 0; i < 2; i++) {
        await commands.get('project.syncFolder')(vscode.Uri.file(drivers));
    }
    const xml = await require('xml2js').parseStringPromise(fs.readFileSync(a, 'utf8'));
    for (const target of xml.Project.Targets[0].Target) {
        const files = target.Groups[0].Group[0].Files[0].File;
        assert.deepStrictEqual(files.map((file) => file.FileName[0]), ['sensor.c'],
            'both targets should contain exactly one sensor.c reference');
    }
    quickPickSelection = undefined;
    for (const loaded of provider.getChildren()) { await commands.get('project.close')(loaded); }
    const [first, second] = await Promise.all([provider.openProject(a), provider.openProject(a)]);
    assert.strictEqual(first, second, 'concurrent opens must return the same project');
    await commands.get('project.close')(first);
    const beforeDownload = events.filter((e) => e === 'task').length;
    await commands.get('project.download')();
    assert.strictEqual(provider.getActiveSelection(), undefined);
    assert.strictEqual(contextKeys.get('keilAssistant.hasActiveTarget'), false);
    assert.strictEqual(events.filter((e) => e === 'task').length, beforeDownload);
    const legacy = path.join(root, 'A', 'USER', 'FlashTest.uvproj');
    fs.writeFileSync(legacy, initial);
    const arm = await provider.openProject(legacy);
    assert.strictEqual(arm.getActiveTarget().getBuildCommand()[1], mdkExePath,
        'a legacy .uvproj with ARM options still uses the MDK toolchain');
    const originalPicker = vscode.window.showQuickPick;
    let choose;
    vscode.window.showQuickPick = (items) => new Promise((resolve) => { choose = () => resolve(items[0]); });
    try {
        const pendingSelection = commands.get('project.selectActiveTarget')();
        await commands.get('project.close')(arm);
        choose();
        await pendingSelection;
        assert.strictEqual(provider.getActiveSelection(), undefined,
            'a delayed picker selection must not reactivate a closed project');
        assert.strictEqual(contextKeys.get('keilAssistant.hasActiveTarget'), false);
        const previousTasks = events.filter((entry) => entry === 'task').length;
        await commands.get('project.download')();
        assert.strictEqual(events.filter((entry) => entry === 'task').length, previousTasks,
            'the direct download command must not start a task for that closed project');
    } finally { vscode.window.showQuickPick = originalPicker; }
    return root;
}

async function testEmptyTargetAndFolderRename(workspaceRoot) {
    const root = path.join(workspaceRoot, 'Empty');
    const hardware = path.join(root, 'Drivers');
    const asm = path.join(root, 'Asm Includes');
    fs.mkdirSync(hardware, { recursive: true });
    fs.mkdirSync(asm);
    const fixture = path.join(root, 'Board.uvprojx');
    fs.writeFileSync(fixture, '<Project><Targets><Target><TargetName>Debug</TargetName><TargetOption>' +
        '<TargetArmAds><Cads/><Aads><VariousControls><IncludePath>Asm Includes</IncludePath>' +
        '</VariousControls></Aads></TargetArmAds></TargetOption></Target></Targets></Project>');
    const project = await provider.openProject(fixture);
    try {
        const c = path.join(hardware, 'first.c');
        fs.writeFileSync(c, 'int first(void){return 1;}\n');
        await fireCreated(c);
        await fireSaved(c);
        const read = () => fs.readFileSync(fixture, 'utf8');
        assert.ok(read().includes('<GroupName>Drivers</GroupName>'), 'the first saved C file creates its group');
        assert.ok(read().includes('<FileName>first.c</FileName>'));

        const movedAsm = path.join(root, 'New Asm Includes');
        fs.renameSync(asm, movedAsm);
        await fireRenamed(asm, movedAsm);
        assert.ok(read().includes('<IncludePath>New Asm Includes</IncludePath>'),
            'renaming an assembler include directory needs no matching source file move');

        fs.writeFileSync(path.join(hardware, 'untracked.c'), '');
        const movedDrivers = path.join(root, 'Moved Drivers');
        fs.renameSync(hardware, movedDrivers);
        const watcher = fireExternalCreated(movedDrivers);
        await fireRenamed(hardware, movedDrivers);
        const copied = path.join(movedDrivers, 'really_new.c');
        fs.writeFileSync(copied, '');
        await Promise.all([watcher, fireExternalCreated(copied)]);
        assert.ok(read().includes('<FileName>first.c</FileName>'));
        assert.ok(read().includes('<FileName>really_new.c</FileName>'),
            'a new file copied into the moved folder should still be imported');
        assert.ok(!read().includes('<FileName>untracked.c</FileName>'),
            'an existing excluded file must not join the build because a folder was renamed');
    } finally { await commands.get('project.close')(project); }
}

async function waitForCpp(name) {
    for (let i = 0; i < 100 && activeCppName !== name; i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.strictEqual(activeCppName, name, 'C/C++ selection must follow the active Keil target');
}

async function testMultiRootProjectSettings(workspaceRoot) {
    const root = path.join(workspaceRoot, 'MultiRoot');
    const a = path.join(root, 'A');
    const b = path.join(root, 'B');
    const excluded = path.join(a, 'Ignored.uvprojx');
    const workspaceProject = path.join(a, 'Manual.uvprojx');
    const folderProject = path.join(b, 'vendor', 'node_modules', 'Folder.uvprojx');
    for (const project of [excluded, workspaceProject, folderProject]) {
        fs.mkdirSync(path.dirname(project), { recursive: true });
        fs.copyFileSync(projectPath, project);
    }
    const folds = [a, b].map((directory) => ({ name: path.basename(directory), uri: vscode.Uri.file(directory) }));
    const previous = { ...vscode.workspace };
    vscode.workspace.workspaceFolders = folds;
    vscode.workspace.getWorkspaceFolder = (uri) => folds.find((folder) =>
        uri.fsPath === folder.uri.fsPath || uri.fsPath.startsWith(folder.uri.fsPath + path.sep));
    vscode.workspace.findFiles = async () => [vscode.Uri.file(excluded)];
    vscode.workspace.getConfiguration = (name, uri) => {
        const config = previous.getConfiguration(name, uri);
        return {
            get: (key) => {
                if (key === 'Project.ExcludeList' && uri?.fsPath === excluded) { return ['Ignored.uvprojx']; }
                if (key === 'Project.FileLocationList' && uri === null) { return ['Manual.uvprojx']; }
                return config.get(key);
            },
            inspect: (key) => key === 'Project.FileLocationList' && uri?.fsPath === b ?
                { workspaceFolderValue: ['${workspaceFolder}/vendor/node_modules/Folder.uvprojx'] } : undefined
        };
    };
    state.clear();
    const previousEditor = vscode.window.activeTextEditor;
    const focus = async root => {
        const editor = { document: { languageId: 'c', uri: vscode.Uri.file(path.join(root, 'main.c')),
            fileName: path.join(root, 'main.c') } };
        vscode.window.activeTextEditor = editor;
        await Promise.all(Array.from(activeEditorChangeListeners, listener => listener(editor)));
    };
    try {
        await focus(a);
        await provider.loadWorkspace(true);
        assert.deepStrictEqual(provider.getChildren().map((project) => project.uvprjFile.path),
            [workspaceProject, folderProject], 'folder settings must exclude and resolve projects in the correct VS Code root');
        const [first, second] = provider.getChildren();
        const firstName = first.getActiveTarget().cppConfigName;
        const secondName = second.getActiveTarget().cppConfigName;
        await waitForCpp(firstName);
        await commands.get('project.active')(second);
        await new Promise(resolve => setTimeout(resolve, 250));
        assert.strictEqual(activeCppName, firstName, 'must not select in a different root');
        await focus(b);
        await waitForCpp(secondName);
        await commands.get('project.close')(second);
        await focus(a);
        await waitForCpp(firstName);
    } finally {
        vscode.window.activeTextEditor = previousEditor;
        for (const project of provider.getChildren()) { await commands.get('project.close')(project); }
        Object.assign(vscode.workspace, previous);
        state.clear();
    }
}

async function testArmCompilerCpu(root) {
    const uv4 = path.join(root, 'Keil', 'UV4', 'UV4.exe');
    const compiler = path.join(root, 'Keil', 'ARM', 'ARMCLANG', 'bin', 'armclang.exe');
    fs.mkdirSync(path.dirname(compiler), { recursive: true });
    fs.writeFileSync(compiler, '');
    const projectPath = path.join(root, 'Cpu.uvprojx');
    const target = (name, cpu, adsCpu) => '<Target><TargetName>' + name + '</TargetName><uAC6>1</uAC6>' +
        '<TargetOption><TargetCommonOption><Cpu>CPUTYPE("' + cpu + '")</Cpu></TargetCommonOption>' +
        '<TargetArmAds><ArmAdsMisc><AdsCpuType>' + adsCpu + '</AdsCpuType></ArmAdsMisc><Cads/></TargetArmAds>' +
        '</TargetOption></Target>';
    fs.writeFileSync(projectPath, '<Project><Targets>' + target('F103', 'Cortex-M3', '') +
        target('Override', 'Cortex-M3', '"Cortex-M0"') + target('F103 Copy', 'Cortex-M3', '') +
        '</Targets></Project>');
    const requests = [];
    const originalExecFile = childProcess.execFile;
    mdkExePath = uv4;
    childProcess.execFile = (exe, args, options, callback) => {
        assert.strictEqual(exe, compiler);
        const cpu = args.find((arg) => arg.startsWith('-mcpu='));
        requests.push(cpu);
        const macro = cpu === '-mcpu=cortex-m3' ? '__ARM_ARCH_7M__' : '__ARM_ARCH_6M__';
        setImmediate(() => callback(null, '#define ' + macro + ' 1\n', ''));
        return { stdin: { end() {} } };
    };
    try {
        dialogSelection = vscode.Uri.file(projectPath);
        await commands.get('explorer.open')();
        const configs = JSON.parse(fs.readFileSync(path.join(root, '.vscode', 'c_cpp_properties.json'), 'utf8'));
        const defines = (name) => configs.configurations.find((item) => item.name === 'Cpu.uvprojx: ' + name).defines;
        assert.ok(defines('F103').includes('__ARM_ARCH_7M__=1'));
        assert.ok(defines('Override').includes('__ARM_ARCH_6M__=1'));
        assert.ok(defines('F103 Copy').includes('__ARM_ARCH_7M__=1'));
        assert.deepStrictEqual(requests, ['-mcpu=cortex-m3', '-mcpu=cortex-m0']);
        const cpuProject = provider.getChildren().find(project => project.uvprjFile.path === projectPath);
        await waitForCpp('Cpu.uvprojx: F103');
        const before = cppSelections.length;
        for (const name of ['Override', 'F103', 'F103 Copy']) {
            quickPickSelection = choice => choice === name;
            await commands.get('project.switch')(cpuProject);
        }
        await waitForCpp('Cpu.uvprojx: F103 Copy');
        assert.deepStrictEqual(cppSelections.slice(before), ['Cpu.uvprojx: F103 Copy'],
            'rapid target changes must only select the final target');
    } finally {
        quickPickSelection = undefined;
        childProcess.execFile = originalExecFile;
        mdkExePath = process.execPath;
    }
}

async function testDownloadToolControls(root) {
    const base = path.join(root, 'Download');
    fs.mkdirSync(base);
    const fixture = path.join(base, 'Probe.uvprojx');
    const options = path.join(base, 'Probe.uvoptx');
    const install = path.join(base, 'Keil');
    const uv4 = path.join(install, 'UV4', 'UV4.exe');
    const stLinkDll = 'STLink\\ST-LINKIII-KEIL_SWO.dll';
    const jLinkDll = 'Segger\\JL2CM3.dll';
    for (const file of [uv4, path.join(install, 'ARM', ...stLinkDll.split('\\')),
        path.join(install, 'ARM', ...jLinkDll.split('\\'))]) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '');
    }
    fs.writeFileSync(path.join(install, 'TOOLS.INI'), [
        '[ARM]', 'CPUDLL0=SARMCM3.DLL(TDRV0,TDRV1)',
        'TDRV0=' + stLinkDll + '("ST-Link Debugger")', 'TDRV1=' + jLinkDll + '("J-LINK / J-TRACE Cortex")'
    ].join('\r\n'));
    fs.writeFileSync(fixture, '<Project><Targets><Target><TargetName>Download</TargetName><TargetOption>' +
        '<TargetArmAds><Cads/></TargetArmAds><DllOption><TargetDllName>SARMCM3.DLL</TargetDllName></DllOption>' +
        '<Utilities><Flash1><UseTargetDll>1</UseTargetDll><UseExternalTool>0</UseExternalTool></Flash1>' +
        '<bUseTDR>1</bUseTDR><Flash2>' + stLinkDll + '</Flash2></Utilities></TargetOption></Target></Targets></Project>');
    fs.writeFileSync(options, '<ProjectOpt><Target><TargetName>Download</TargetName><TargetOption>' +
        '<DebugOpt><pMon>' + stLinkDll + '</pMon></DebugOpt></TargetOption></Target></ProjectOpt>');
    const tools = require(path.join(extensionRoot, 'dist', 'src', 'KeilDownloadTools'));
    const enumerate = tools.queryWindowsUsbDevices;
    let usb = [{ id: 'USB\\VID_1366&PID_0101\\test', name: 'SEGGER J-Link', problem: 0 }];
    const stDevice = { id: 'USB\\VID_0483&PID_3748\\test', name: 'ST-Link', problem: 0 };
    const detect = (current, devices) => tools.detectDriver(uv4, 'SARMCM3.DLL', current, devices);
    assert.strictEqual((await detect(jLinkDll, [stDevice, ...usb])).dll, jLinkDll);
    assert.strictEqual((await detect(stLinkDll, [{ ...stDevice, problem: 28 }, ...usb])).dll, jLinkDll);
    assert.strictEqual(await detect(stLinkDll, []), undefined);
    assert.strictEqual(await detect(stLinkDll, [{ id: 'USB', name: 'DAPLink' }]), undefined);
    assert.strictEqual(tools.useAutoProbe(undefined, 'external', ''), false);
    assert.strictEqual(tools.useAutoProbe(undefined, 'debug', 'DbgFM.dll'), false);
    tools.queryWindowsUsbDevices = async () => usb;
    mdkExePath = uv4;
    try {
        dialogSelection = vscode.Uri.file(fixture);
        await commands.get('explorer.open')();
        quickPickSelection = choice => choice.target?.targetName === 'Download';
        await commands.get('project.selectActiveTarget')();
        const item = statusItems.find(item => item.command === 'project.selectDownloadTool');
        assert.ok(item.visible);
        const waitForStatus = async (text, attempts = 75) => {
            for (let i = 0; i < attempts && !item.text.includes(text); i++) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            assert.ok(item.text.includes(text), 'Expected ' + text + ', got ' + item.text);
        };
        const taskCount = () => events.filter(value => value === 'task').length;
        const count = taskCount();
        const assertDriver = dll => assert.ok(fs.readFileSync(options, 'utf8').includes('<pMon>' + dll + '</pMon>'));
        await waitForStatus('自动 · J-Link · USB 已连接');
        assertDriver(jLinkDll);
        usb = [];
        await waitForStatus('J-Link · 未检测到 USB', 200);
        assertDriver(jLinkDll);
        vscode.workspace.textDocuments = [{ fileName: options, isDirty: true }];
        usb = [stDevice];
        await waitForStatus('等待重试', 200);
        assertDriver(jLinkDll);
        vscode.workspace.textDocuments = [];
        await waitForStatus('自动 · ST-Link · USB 已连接', 200);
        assertDriver(stLinkDll);
        assert.strictEqual(taskCount(), count, 'Plugging in probes must not start a download');
        quickPickSelection = choice => choice.driver?.dll === jLinkDll;
        await commands.get('project.selectDownloadTool')();
        assert.strictEqual(taskCount(), count, 'Changing the driver must not flash the device');
        assert.ok(fs.readFileSync(options, 'utf8').includes('<pMon>' + jLinkDll + '</pMon>'));
        await waitForStatus('J-Link · 未检测到 USB');
        assert.ok(!item.text.includes('自动'));
        await commands.get('project.download')();
        assert.ok(fs.readFileSync(options, 'utf8').includes('<pMon>' + jLinkDll + '</pMon>'));
        finishTask();
        await new Promise(resolve => setImmediate(resolve));

        await commands.get('project.build')();
        assert.strictEqual(taskCount(), count + 2);
        quickPickSelection = choice => choice.driver?.dll === stLinkDll;
        await commands.get('project.selectDownloadTool')();
        assert.ok(fs.readFileSync(options, 'utf8').includes('<pMon>' + jLinkDll + '</pMon>'));
        finishTask();
        await new Promise(resolve => setImmediate(resolve));
        quickPickSelection = choice => choice.label.includes('自动识别');
        await commands.get('project.selectDownloadTool')();
        await waitForStatus('自动 · ST-Link · USB 已连接');
        assertDriver(stLinkDll);
        assert.strictEqual(taskCount(), count + 2);
        await commands.get('project.download')();
        assert.ok(fs.readFileSync(options, 'utf8').includes('<pMon>' + stLinkDll + '</pMon>'));
        finishTask();
        usb = [];
        await waitForStatus('ST-Link · 未检测到 USB', 350);
    } finally {
        tools.queryWindowsUsbDevices = enumerate;
        mdkExePath = process.execPath;
        quickPickSelection = undefined;
    }
}

async function main() {
    const manifest = JSON.parse(fs.readFileSync(path.join(extensionRoot, 'package.json'), 'utf8'));
    const gcc = manifest.contributes.problemMatchers.find((matcher) => matcher.name === 'gcc').pattern[0];
    const diagnostic = new RegExp(gcc.regexp).exec("main.c:1:10: fatal error: 'lcd.h' file not found");
    assert.ok(diagnostic);
    assert.strictEqual(diagnostic[gcc.severity], 'error');
    assert.strictEqual(diagnostic[gcc.file], 'main.c');
    assert.deepStrictEqual(manifest.contributes.keybindings.map((key) => key.when),
        Array(3).fill('keilAssistant.hasActiveTarget'));
    assert.ok(manifest.contributes.menus['view/item/context'].some((entry) =>
        entry.command === 'project.removeGroup' && entry.when === 'viewItem == FileGroup'),
    'group deletion should be available from a Keil group');
    assert.ok(manifest.contributes.menus['explorer/context'].some((entry) =>
        entry.command === 'project.syncFolder'),
    'existing folders should have a sync command in the VS Code Explorer');
    for (const command of ['project.buildAndDownload', 'project.rebuildAndDownload']) {
        assert.ok(manifest.contributes.menus['view/title'].some((entry) => entry.command === command &&
            entry.group.startsWith('navigation')), `${command} should be visible in the Keil view toolbar`);
        assert.ok(manifest.contributes.menus['view/item/context'].some((entry) => entry.command === command &&
            entry.group === 'inline'), `${command} should be visible on a Keil target row`);
        const icon = manifest.contributes.commands.find((entry) => entry.command === command)?.icon;
        const builtInIcon = typeof icon === 'string' && /^\$\([a-z-]+\)$/.test(icon);
        const svgIcon = icon?.light && fs.existsSync(path.join(extensionRoot, icon.light));
        assert.ok(builtInIcon || svgIcon, `${command} needs a visible icon`);
    }
    assert.ok(manifest.contributes.menus['view/item/context'].some((entry) =>
        entry.command === 'project.createLauncher' && entry.when === 'viewItem == Project'),
    'launcher generation should be available from a Keil project');
    const launcherLanguage = manifest.contributes.languages.find((lang) => lang.id === 'keil-vscode-launcher');
    assert.ok(launcherLanguage && launcherLanguage.extensions.includes('.keilvscode'));
    assert.ok(fs.existsSync(path.join(extensionRoot, launcherLanguage.icon.light)));
    assert.ok(fs.existsSync(path.join(extensionRoot, 'res', 'icons', 'keil-launcher.ico')));
    const extension = require(path.join(extensionRoot, 'dist', 'src', 'extension'));
    const context = {
        extensionPath: extensionRoot,
        subscriptions: [],
        workspaceState: {
            get: (key, fallback) => state.has(key) ? state.get(key) : fallback,
            update: async (key, value) => { state.set(key, value); }
        },
        globalState: {
            get: (key, fallback) => globalState.has(key) ? globalState.get(key) : fallback,
            update: async (key, value) => {
                if (value === undefined) { globalState.delete(key); }
                else { globalState.set(key, value); }
            }
        }
    };
    extension.activate(context);
    assert.strictEqual(contextKeys.get('keilAssistant.hasActiveTarget'), false);
    assert.strictEqual(statusItems.length, 6);
    assert.strictEqual(statusItems[0].command, 'explorer.open');
    assert.strictEqual(statusItems[0].visible, true);
    assert.ok(statusItems.slice(1).every((item) => !item.visible));
    for (let i = 0; i < 100 && provider.getChildren().length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const projects = provider.getChildren();
    assert.strictEqual(projects.length, 1, 'nested project should load');
    assert.strictEqual(contextKeys.get('keilAssistant.hasActiveTarget'), true);
    assert.strictEqual(projects[0].uvprjFile.path, projectPath);
    assert.ok(statusItems[0].text.includes('Target 1'));
    assert.ok(statusItems.slice(1).every((item) => item.visible));
    assert.deepStrictEqual(statusItems.slice(1).map((item) => item.command),
        ['project.build', 'project.rebuild', 'project.buildAndDownload', 'project.rebuildAndDownload',
            'project.selectDownloadTool']);
    assert.ok(statusItems[3].text.includes('编译下载'));
    assert.ok(statusItems[4].text.includes('重新编译下载'));
    const uncPath = '\\\\server\\share\\include\\board.h';
    assert.strictEqual(projects[0].toAbsolutePath(uncPath), path.normalize(uncPath),
        'UNC include paths must remain absolute');
    assert.ok(!events.some((value) => value === 'command:vscode.openFolder'), 'workspace should stay open');
    const generatedLauncherPath = path.join(projectDir, 'Project.keilvscode');
    assert.ok(fs.existsSync(generatedLauncherPath), 'auto-created .keilvscode launcher should sit beside Project.uvprojx');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(generatedLauncherPath, 'utf8')), {
        version: 1,
        folder: '../../..',
        project: 'Project.uvprojx'
    });
    assert.deepStrictEqual(state.get('KeilAssistant.SelectedProjects'), [projectPath]);

    const cppPath = path.join(testRoot, '.vscode', 'c_cpp_properties.json');
    assert.ok(fs.existsSync(cppPath), 'IntelliSense config should be at workspace root');
    const cpp = JSON.parse(fs.readFileSync(cppPath, 'utf8'));
    assert.ok(cpp.configurations[0].defines.includes('STM32F103xE'));
    await waitForCpp(cpp.configurations[0].name);
    assert.deepStrictEqual(cppSelections, [activeCppName, activeCppName],
        'retry when cpptools ignores the new configuration before its file watcher runs');
    const changeSync = enabled => {
        autoSelectCpp = enabled;
        for (const listener of configurationListeners) {
            listener({ affectsConfiguration: key => key === 'KeilAssistant.Project.AutoSelectCppConfiguration' });
        }
    };
    activeCppName = 'Win32';
    changeSync(false);
    await commands.get('project.active')(projects[0]);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.strictEqual(activeCppName, 'Win32', 'manual selection is respected when auto selection is off');
    changeSync(true);
    await waitForCpp(cpp.configurations[0].name);

    const referenceTarget = projects[0].getTargets()[0];
    const referenceSource = referenceTarget.getFileGroups()[0].sources[0];
    const depPath = path.join(projectDir, 'Objects', 'main.d');
    fs.mkdirSync(path.dirname(depPath), { recursive: true });
    fs.writeFileSync(depPath, 'main.o:\n1: ../Inc/one.h\n');
    const originalReadFile = fs.readFileSync;
    let dependencyReads = 0;
    fs.readFileSync = (...args) => {
        if (path.resolve(args[0]) === depPath) { dependencyReads++; }
        return originalReadFile(...args);
    };
    try {
        referenceTarget.updateSourceRefs(false);
        assert.ok(referenceSource.children.some((source) => source.label === 'one.h'));
        referenceTarget.updateSourceRefs(false);
        assert.strictEqual(dependencyReads, 1, 'unchanged dependency files should not be read again');
        fs.writeFileSync(depPath, 'main.o:\n1: ../Inc/two-long.h\n');
        referenceTarget.updateSourceRefs(false);
        assert.ok(referenceSource.children.some((source) => source.label === 'two-long.h'));
        assert.strictEqual(dependencyReads, 2, 'changed dependency files should refresh');
        fs.unlinkSync(depPath);
        referenceTarget.updateSourceRefs(false);
        assert.strictEqual(referenceSource.children, undefined, 'removed dependency files should clear stale references');
    } finally {
        fs.readFileSync = originalReadFile;
    }

    await commands.get('project.build')();
    assert.ok(events.indexOf('save') < events.indexOf('task'), 'save should precede build');
    const firstBuildProgress = progressRuns[progressRuns.length - 1];
    assert.strictEqual(firstBuildProgress.options.location, vscode.ProgressLocation.Window);
    assert.ok(firstBuildProgress.reports.some((report) => report.message.includes('编译进度 0%：正在编译')),
        'build activity should show progress in the bottom status bar');
    await new Promise((resolve) => setTimeout(resolve, 380));
    assert.ok(firstBuildProgress.reports.some((report) => /编译进度 [1-9][0-9]?%：正在编译/.test(report.message)),
        'the percentage should advance while Keil is still compiling');
    assert.ok(!firstBuildProgress.reports.some((report) => report.message.includes('编译进度 100%')),
        'an unfinished build must not show 100%');
    assert.strictEqual(latestTask.execution.options.cwd, projectDir);
    assert.strictEqual(latestTask.execution.args[latestTask.execution.args.indexOf('--prjPath') + 1], projectPath);
    const firstBuild = latestTask;
    const taskCount = () => events.filter((value) => value === 'task').length;
    const buildLogPath = path.join(projectDir, '.vscode', 'uv4.log');
    const firstTaskCount = taskCount();
    await commands.get('project.rebuild')();
    await commands.get('project.download')();
    assert.strictEqual(taskCount(), firstTaskCount, 'rebuild and download must wait while a build owns the shared log');
    assert.ok(events.some((value) => value.startsWith('warning:Keil 工程 ') && value.includes('正在编译')));
    await projects[0].reload();
    await commands.get('project.build')(projects[0]);
    assert.strictEqual(taskCount(), firstTaskCount, 'a project reload must not release a still-running task lock');
    finishTask(firstBuild);
    assert.strictEqual(taskEndListeners.size, 0, 'task end listener should be disposed');
    assert.strictEqual(taskProcessEndListeners.size, 0, 'process end listener should be disposed');
    await commands.get('project.build')(projects[0]);
    assert.strictEqual(taskCount(), firstTaskCount + 1, 'project tree build should use its active target after task end');
    finishTask();
    const beforeFailedWorkflow = taskCount();
    const failedWorkflow = commands.get('project.buildAndDownload')();
    for (let attempt = 0; attempt < 20 && taskCount() === beforeFailedWorkflow; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.strictEqual(taskCount(), beforeFailedWorkflow + 1);
    const failedBuildProgress = progressRuns[progressRuns.length - 1];
    fs.writeFileSync(buildLogPath, [
        '..\\src (test)\\stm32.c(23): error:  #35: Invalid test directive',
        '..\\Asm\\init.s(7): warning: A1313W: Missing END directive',
        '../Core/board.c:14:5: fatal error: clang test message',
        '*** ERROR C202 IN LINE 8 OF ..\\Core\\legacy.c: c51 test message'
    ].join('\n'));
    finishTask(latestTask, 1);
    await failedWorkflow;
    const problems = Array.from(diagnosticCollections.values()).flatMap((entries) => entries.map(([uri, items]) =>
        [uri.fsPath, items[0].range.start.line, items[0].range.start.character, items[0].code, items[0].severity]));
    assert.deepStrictEqual(problems, [
        [path.join(projectDir, '..', 'src (test)', 'stm32.c'), 22, 0, '#35', 0],
        [path.join(projectDir, '..', 'Asm', 'init.s'), 6, 0, 'A1313W', 1],
        [path.join(projectDir, '..', 'Core', 'board.c'), 13, 4, undefined, 0],
        [path.join(projectDir, '..', 'Core', 'legacy.c'), 7, 0, 'C202', 0]
    ], 'Keil warnings and errors must point to actual project-relative files and locations');
    assert.strictEqual(taskCount(), beforeFailedWorkflow + 1, 'a failed build must not start flashing');
    assert.ok(!failedBuildProgress.reports.some((report) => report.message.includes('编译进度 100%')),
        'a failed build must keep its last percentage');
    assert.ok(events.some((value) => value.includes('编译未成功，已取消下载')));

    const beforeSuccessfulWorkflow = taskCount();
    const successfulWorkflow = commands.get('project.buildAndDownload')();
    for (let attempt = 0; attempt < 20 && taskCount() === beforeSuccessfulWorkflow; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.strictEqual(taskCount(), beforeSuccessfulWorkflow + 1);
    const successfulBuildProgress = progressRuns[progressRuns.length - 1];
    // Uv4Caller translates Keil's warning-only exit code 1 to success (0).
    finishTask(latestTask, 0);
    assert.ok(Array.from(diagnosticCollections.values()).every((entries) => !entries.length),
        'finishing another build must clear outdated diagnostics rather than reuse its predecessor log');
    for (let attempt = 0; attempt < 20 && taskCount() === beforeSuccessfulWorkflow + 1; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.strictEqual(taskCount(), beforeSuccessfulWorkflow + 2,
        'a build with warnings may start download');
    assert.ok(successfulBuildProgress.reports.some((report) => report.message.includes('编译进度 100%：编译完成')),
        'only a successful build should finish at 100%');
    assert.ok(latestTask.execution.args.some((arg) => arg.includes(' -f ')),
        'the second task should flash the target');
    const buildDownloadProgress = progressRuns[progressRuns.length - 1];
    assert.strictEqual(buildDownloadProgress.options.location, vscode.ProgressLocation.Window);
    assert.strictEqual(buildDownloadProgress.active, true, 'download progress should remain visible while flashing');
    assert.ok(buildDownloadProgress.reports.some((report) => report.message.includes('阶段 0%')));
    fs.writeFileSync(buildLogPath, 'Load "Objects/Project.axf"\nErase Done.');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(buildDownloadProgress.reports.some((report) => report.increment === 33 &&
        report.message.includes('阶段 33%：擦除完成，正在写入') && report.message.includes('▰▰▰')));
    fs.appendFileSync(buildLogPath, 'Programming Done.');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(buildDownloadProgress.reports.some((report) => report.increment === 34 &&
        report.message.includes('阶段 67%：写入完成，正在校验') && report.message.includes('▰▰▰▰▰▰▰')));
    fs.appendFileSync(buildLogPath, 'Verify OK.');
    finishTask();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.strictEqual(buildDownloadProgress.active, true,
        'a fast download should keep the completed progress visible briefly');
    await successfulWorkflow;
    assert.ok(buildDownloadProgress.reports.some((report) => report.increment === 33 &&
        report.message.includes('阶段 100%：校验完成')));
    assert.strictEqual(buildDownloadProgress.active, false, 'download progress should close when flashing ends');
    assert.ok(events.some((value) => value.includes('Keil 下载阶段 100%：已完成')));
    assert.ok(!events.some((value) => value.startsWith('info:Keil 下载命令已完成')),
        'successful downloads should not show a result popup');

    const beforeRebuildWorkflow = taskCount();
    const rebuildWorkflow = commands.get('project.rebuildAndDownload')();
    for (let attempt = 0; attempt < 20 && taskCount() === beforeRebuildWorkflow; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.strictEqual(taskCount(), beforeRebuildWorkflow + 1);
    assert.ok(latestTask.execution.args.some((arg) => arg.includes(' -r ')),
        'rebuild-and-download must run a full rebuild');
    finishTask();
    for (let attempt = 0; attempt < 20 && taskCount() === beforeRebuildWorkflow + 1; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.strictEqual(taskCount(), beforeRebuildWorkflow + 2);
    assert.ok(latestTask.execution.args.some((arg) => arg.includes(' -f ')),
        'rebuild-and-download should flash only after rebuilding');
    const rebuildDownloadProgress = progressRuns[progressRuns.length - 1];
    assert.strictEqual(rebuildDownloadProgress.active, true);
    finishTask();
    await rebuildWorkflow;
    assert.strictEqual(rebuildDownloadProgress.active, false);

    const beforeFailedRebuild = taskCount();
    const failedRebuild = commands.get('project.rebuildAndDownload')();
    for (let attempt = 0; attempt < 20 && taskCount() === beforeFailedRebuild; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.strictEqual(taskCount(), beforeFailedRebuild + 1);
    finishTask(latestTask, 1);
    await failedRebuild;
    assert.strictEqual(taskCount(), beforeFailedRebuild + 1,
        'a failed full rebuild must not start flashing');
    assert.ok(events.some((value) => value.includes('重新编译未成功，已取消下载')));
    const beforeUnknownResult = taskCount();
    const unknownResultWorkflow = commands.get('project.buildAndDownload')();
    for (let attempt = 0; attempt < 20 && taskCount() === beforeUnknownResult; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.strictEqual(taskCount(), beforeUnknownResult + 1);
    const beforeCancelledXml = fs.readFileSync(projectPath);
    const cancelledDir = path.join(projectDir, 'CancelledDriver');
    fs.mkdirSync(cancelledDir);
    fs.writeFileSync(path.join(cancelledDir, 'cancelled.h'), '');
    fs.writeFileSync(buildLogPath, "main.c:1:10: fatal error: 'cancelled.h' file not found\n");
    for (const listener of Array.from(taskEndListeners)) {
        listener({ execution: { task: latestTask } });
    }
    await unknownResultWorkflow;
    assert.strictEqual(taskCount(), beforeUnknownResult + 1,
        'a task without a process exit result must not start flashing');
    assert.strictEqual(taskProcessEndListeners.size, 0);
    assert.deepStrictEqual(fs.readFileSync(projectPath), beforeCancelledXml,
        'an unknown exit must not edit IncludePath even when the current log names a repairable header');
    const beforeUnsavedWorkflow = taskCount();
    saveAllResult = false;
    await commands.get('project.buildAndDownload')();
    saveAllResult = true;
    assert.strictEqual(taskCount(), beforeUnsavedWorkflow, 'unsaved files must prevent flashing');
    assert.ok(events.some((value) => value.includes('文件未保存，已取消 Keil 编译和下载')));
    taskStartError = new Error('test task start failure');
    await commands.get('project.build')();
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(events.some((value) => value.includes('Keil 编译启动失败：test task start failure')));
    assert.strictEqual(taskEndListeners.size, 0, 'failed start should dispose its task listener');
    const countAfterFailure = taskCount();
    await commands.get('project.build')();
    assert.strictEqual(taskCount(), countAfterFailure + 1, 'failed task start should release the shared log lock');
    finishTask();
    await commands.get('project.active')();
    await commands.get('project.switch')();
    await commands.get('item.copyValue')();
    assert.ok(events.some((value) => value.includes('请在 Keil 工程树中选择条目后使用“复制条目内容”。')));

    const sourceDir = path.join(testRoot, 'Core', 'Src');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'main.c'), 'int main(void) { return 0; }\n');
    const waitForTaskCount = async (expected) => {
        for (let attempt = 0; attempt < 100 && taskCount() < expected; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.strictEqual(taskCount(), expected, 'missing-header repair should retry the Keil build once: ' +
            events.filter((value) => /warning:|error:|info:|quickPick/.test(value)).slice(-7).join(' | '));
    };
    const displayDir = path.join(testRoot, 'SYSTEM', 'lcd');
    fs.mkdirSync(displayDir, { recursive: true });
    fs.writeFileSync(path.join(displayDir, 'lcd.h'), '#pragma once\n');
    const beforeHeaderRepair = taskCount();
    const repairedWorkflow = commands.get('project.buildAndDownload')();
    await waitForTaskCount(beforeHeaderRepair + 1);
    fs.writeFileSync(buildLogPath,
        '..\\USER\\main.h(14): error:  #5: cannot open source input file "lcd.h": No such file or directory\n');
    finishTask(latestTask, 1);
    await waitForTaskCount(beforeHeaderRepair + 2);
    assert.ok(latestTask.execution.args.some((arg) => arg.includes(' -b ')),
        'header-path repair should retry the build before flashing');
    assert.ok(fs.readFileSync(projectPath, 'utf8').replace(/\\/g, '/').includes(
        path.relative(projectDir, displayDir).replace(/\\/g, '/')),
    'a missing header in a new hardware directory should add that directory to the Keil target');
    finishTask();
    await waitForTaskCount(beforeHeaderRepair + 3);
    assert.ok(latestTask.execution.args.some((arg) => arg.includes(' -f ')),
        'the repaired build should finish before downloading');
    finishTask();
    await repairedWorkflow;

    const firstHeaderDir = path.join(testRoot, 'Modules', 'First');
    const secondHeaderDir = path.join(testRoot, 'Modules', 'Second');
    fs.mkdirSync(firstHeaderDir, { recursive: true });
    fs.mkdirSync(secondHeaderDir, { recursive: true });
    fs.writeFileSync(path.join(firstHeaderDir, 'driver.h'), '#pragma once\n');
    fs.writeFileSync(path.join(secondHeaderDir, 'driver.h'), '#pragma once\n');
    quickPickSelection = (choice) => choice.candidate?.headerPath === path.join(secondHeaderDir, 'driver.h');
    const beforeAmbiguousRepair = taskCount();
    await commands.get('project.build')();
    fs.writeFileSync(buildLogPath,
        "main.c:1:10: fatal error: 'driver.h' file not found\n");
    finishTask(latestTask, 1);
    await waitForTaskCount(beforeAmbiguousRepair + 2);
    quickPickSelection = undefined;
    assert.ok(fs.readFileSync(projectPath, 'utf8').replace(/\\/g, '/').includes(
        path.relative(projectDir, secondHeaderDir).replace(/\\/g, '/')),
    'duplicate header names should use the directory selected by the user');
    assert.ok(!fs.readFileSync(projectPath, 'utf8').replace(/\\/g, '/').includes(
        path.relative(projectDir, firstHeaderDir).replace(/\\/g, '/')),
    'a duplicate header directory must not be guessed');
    finishTask();

    const beforeMissingHeader = taskCount();
    await commands.get('project.build')();
    fs.writeFileSync(buildLogPath,
        '..\\USER\\main.h(14): error:  #5: cannot open source input file "not_copied.h": No such file or directory\n');
    finishTask(latestTask, 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.strictEqual(taskCount(), beforeMissingHeader + 1,
        'a header absent from the project must not trigger a blind build retry');
    assert.ok(events.some((value) => value.includes('没有在当前工程目录中找到 not_copied.h')));

    const disabledSourcePath = path.join(sourceDir, 'disabled_auto.c');
    autoAddEnabled = false;
    fs.writeFileSync(disabledSourcePath, 'void disabled_auto(void) {}\n');
    await fireCreated(disabledSourcePath);
    await fireSaved(disabledSourcePath);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.strictEqual(referenceCount('disabled_auto.c'), 0,
        'the auto-add setting should prevent an implicit project edit');
    autoAddEnabled = true;

    const autoSourcePath = path.join(sourceDir, 'auto_unique.c');
    const quickPicksBeforeAuto = events.filter((value) => value === 'quickPick').length;
    fs.writeFileSync(autoSourcePath, '');
    await fireCreated(autoSourcePath);
    assert.strictEqual(referenceCount('auto_unique.c'), 0,
        'a newly created empty C file should wait for its first save');
    fs.writeFileSync(autoSourcePath, 'void auto_unique(void) {}\n');
    await fireSaved(autoSourcePath);
    await waitForReference('auto_unique.c');
    assert.strictEqual(await groupForFile('auto_unique.c'), 'Application',
        'a directory listed by one group should select that group automatically');
    assert.strictEqual(events.filter((value) => value === 'quickPick').length, quickPicksBeforeAuto,
        'a unique directory-to-group match should not ask for a group');
    await fireSaved(autoSourcePath);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.strictEqual(referenceCount('auto_unique.c'), 1,
        'saving an automatically added source again must not add another reference');

    const hardwareDir = path.join(testRoot, 'HARDWARE');
    fs.mkdirSync(hardwareDir);
    const hardwareC = path.join(hardwareDir, 'hardware_driver.c');
    const hardwareH = path.join(hardwareDir, 'hardware_driver.h');
    fs.writeFileSync(hardwareC, 'void hardware_driver(void) {}\n');
    fs.writeFileSync(hardwareH, '#pragma once\n');
    await fireExternalCreated(hardwareDir);
    await waitForReference('hardware_driver.c');
    await fireExternalCreated(hardwareDir, hardwareC, hardwareH);
    assert.strictEqual(referenceCount('hardware_driver.c'), 1, 'overlapping directory and file events must deduplicate');
    assert.strictEqual(await groupForFile('hardware_driver.c'), 'HARDWARE',
        'Explorer-copied sources should create and use the matching Keil group');
    assert.strictEqual(referenceCount('hardware_driver.h'), 0,
        'headers should stay on disk instead of being added to the Keil group');
    assert.ok(fs.readFileSync(projectPath, 'utf8').replace(/\\/g, '/').includes(
        path.relative(projectDir, hardwareDir).replace(/\\/g, '/')),
    'a copied C file with a sibling header should add its directory to IncludePath');
    const hardwareGroup = provider.getChildren(provider.getChildren(projects[0])[0])
        .find((item) => item.label === 'HARDWARE');
    assert.ok(hardwareGroup);
    await commands.get('project.removeGroup')(hardwareGroup);
    assert.ok(!fs.readFileSync(projectPath, 'utf8').includes('<GroupName>HARDWARE</GroupName>'));
    assert.strictEqual(referenceCount('hardware_driver.c'), 0);
    assert.ok(fs.existsSync(hardwareC) && fs.existsSync(hardwareH),
        'removing a group must keep its source and header files on disk');
    await commands.get('project.syncFolder')(vscode.Uri.file(hardwareDir));
    await waitForReference('hardware_driver.c');
    assert.strictEqual(referenceCount('hardware_driver.h'), 0,
        'folder sync should add only C files, not sibling headers');

    const { createGroupInKeilProject, addFileToKeilProject } =
        require(path.join(extensionRoot, 'dist', 'src', 'KeilProjectEditor'));
    const systemDir = path.join(testRoot, 'SYSTEM');
    const delayDir = path.join(systemDir, 'delay');
    const sysDir = path.join(systemDir, 'sys');
    const lcdDir = path.join(systemDir, 'lcd');
    for (const directory of [delayDir, sysDir, lcdDir]) { fs.mkdirSync(directory, { recursive: true }); }
    const delaySource = path.join(delayDir, 'delay.c');
    const sysSource = path.join(sysDir, 'sys.c');
    const oldLeafSource = path.join(lcdDir, 'old_leaf.c');
    for (const source of [delaySource, sysSource, oldLeafSource]) { fs.writeFileSync(source, 'void f(void) {}\n'); }
    await createGroupInKeilProject(projectPath, 'Target 1', 'SYSTEM');
    await addFileToKeilProject(projectPath, 'Target 1', 'SYSTEM', delaySource);
    await addFileToKeilProject(projectPath, 'Target 1', 'SYSTEM', sysSource);
    await createGroupInKeilProject(projectPath, 'Target 1', 'lcd');
    await addFileToKeilProject(projectPath, 'Target 1', 'lcd', oldLeafSource);
    await projects[0].reload();
    const nestedSource = path.join(lcdDir, 'lcd_new.c');
    fs.writeFileSync(nestedSource, 'void lcd_new(void) {}\n');
    await fireExternalCreated(nestedSource);
    await waitForReference('lcd_new.c');
    assert.strictEqual(await groupForFile('lcd_new.c'), 'SYSTEM',
        'a parent SYSTEM group should win over a wrongly created same-directory leaf group');
    const wrongLeafGroup = provider.getChildren(provider.getChildren(projects[0])[0])
        .find((item) => item.label === 'lcd');
    await commands.get('project.removeGroup')(wrongLeafGroup);
    await commands.get('project.syncFolder')(vscode.Uri.file(systemDir));
    assert.strictEqual(await groupForFile('old_leaf.c'), 'SYSTEM',
        'deleting the wrong group and rescanning SYSTEM should repair old references');

    const unknownDir = path.join(testRoot, 'Core', 'NewAuto');
    const unknownPath = path.join(unknownDir, 'auto_unknown_directory.c');
    fs.mkdirSync(unknownDir, { recursive: true });
    const quickPicksBeforeUnknown = events.filter((value) => value === 'quickPick').length;
    fs.writeFileSync(unknownPath, 'void auto_unknown_directory(void) {}\n');
    await fireCreated(unknownPath);
    await fireSaved(unknownPath);
    await waitForReference('auto_unknown_directory.c');
    assert.strictEqual(events.filter((value) => value === 'quickPick').length, quickPicksBeforeUnknown + 1,
        'an unrecognized directory should ask once even with a single available group');

    const dirtySavePath = path.join(sourceDir, 'auto_dirty_then_clean.c');
    fs.writeFileSync(dirtySavePath, '');
    await fireCreated(dirtySavePath);
    fs.writeFileSync(dirtySavePath, 'void auto_dirty_then_clean(void) {}\n');
    await fireSaved(dirtySavePath, true);
    assert.strictEqual(referenceCount('auto_dirty_then_clean.c'), 0,
        'a still-dirty save should not add an incomplete file to the project');
    await fireSaved(dirtySavePath);
    await waitForReference('auto_dirty_then_clean.c');

    const pendingOldPath = path.join(sourceDir, 'auto_before_rename.c');
    const pendingNewPath = path.join(sourceDir, 'auto_after_rename.c');
    fs.writeFileSync(pendingOldPath, '');
    await fireCreated(pendingOldPath);
    fs.renameSync(pendingOldPath, pendingNewPath);
    await fireRenamed(pendingOldPath, pendingNewPath);
    fs.writeFileSync(pendingNewPath, 'void auto_after_rename(void) {}\n');
    await fireSaved(pendingNewPath);
    await waitForReference('auto_after_rename.c');
    assert.strictEqual(referenceCount('auto_before_rename.c'), 0,
        'renaming a pending new file must not leave its old name in the project');

    const pendingDeletePath = path.join(sourceDir, 'auto_before_delete.c');
    fs.writeFileSync(pendingDeletePath, '');
    await fireCreated(pendingDeletePath);
    fs.unlinkSync(pendingDeletePath);
    await fireDeleted(pendingDeletePath);
    assert.strictEqual(referenceCount('auto_before_delete.c'), 0,
        'deleting a pending new file must not create a stale project reference');

    const queuedOldPath = path.join(sourceDir, 'auto_queued_old.c');
    const queuedNewPath = path.join(sourceDir, 'auto_queued_new.c');
    fs.writeFileSync(queuedOldPath, 'void auto_queued_new(void) {}\n');
    await fireCreated(queuedOldPath);
    const queuedSave = fireSaved(queuedOldPath);
    fs.renameSync(queuedOldPath, queuedNewPath);
    await fireRenamed(queuedOldPath, queuedNewPath);
    await queuedSave;
    await waitForReference('auto_queued_new.c');
    assert.strictEqual(referenceCount('auto_queued_old.c'), 0,
        'renaming after the first save but before auto-add must use the new path');

    const queuedDeletePath = path.join(sourceDir, 'auto_queued_delete.c');
    fs.writeFileSync(queuedDeletePath, 'void auto_queued_delete(void) {}\n');
    await fireCreated(queuedDeletePath);
    const deletedSave = fireSaved(queuedDeletePath);
    fs.unlinkSync(queuedDeletePath);
    await fireDeleted(queuedDeletePath);
    await deletedSave;
    assert.strictEqual(referenceCount('auto_queued_delete.c'), 0,
        'deleting after the first save but before auto-add must cancel the queued edit');

    const newSourcePath = path.join(testRoot, 'Core', 'Src', 'new.c');
    fs.mkdirSync(path.dirname(newSourcePath), { recursive: true });
    fs.writeFileSync(newSourcePath, 'void new_function(void) {}\n');
    await commands.get('project.addFile')(vscode.Uri.file(newSourcePath));
    assert.ok(fs.readFileSync(projectPath, 'utf8').includes('<FileName>new.c</FileName>'), 'saved C file should be added to .uvprojx');
    const target = provider.getChildren(projects[0])[0];
    const group = provider.getChildren(target).find((item) => item.label === 'Application');
    assert.ok(group, 'Application group should remain visible');
    assert.ok(provider.getChildren(group).some((item) => item.label === 'new.c'), 'Keil tree should refresh with the new file');

    await commands.get('project.createGroup')();
    const targetWithGroup = provider.getChildren(projects[0])[0];
    const createdGroup = provider.getChildren(targetWithGroup).find((item) => item.label === 'Board & IO');
    assert.ok(createdGroup, 'created Keil group should appear after reload');
    assert.deepStrictEqual(provider.getChildren(createdGroup), [], 'new Keil group should be empty');
    assert.ok(fs.readFileSync(projectPath, 'utf8').includes('<GroupName>Board &amp; IO</GroupName>'));

    const secondGroupMarkerPath = path.join(sourceDir, 'board_group_marker.c');
    fs.writeFileSync(secondGroupMarkerPath, 'void board_group_marker(void) {}\n');
    dialogSelection = vscode.Uri.file(secondGroupMarkerPath);
    await commands.get('project.addFileToGroup')(createdGroup);
    assert.strictEqual(await groupForFile('board_group_marker.c'), 'Board & IO');

    const ambiguousPath = path.join(sourceDir, 'auto_ambiguous.c');
    const quickPicksBeforeMapping = events.filter((value) => value === 'quickPick').length;
    quickPickSelection = (choice) => choice.label === 'Board & IO' || choice.group?.label === 'Board & IO';
    fs.writeFileSync(ambiguousPath, '');
    await fireCreated(ambiguousPath);
    fs.writeFileSync(ambiguousPath, 'void auto_ambiguous(void) {}\n');
    const originalPicker = vscode.window.showQuickPick;
    let pickStarted;
    let confirmGroup;
    const visiblePicker = new Promise(resolve => { pickStarted = resolve; });
    const groupDecision = new Promise(resolve => { confirmGroup = resolve; });
    const beforeFirstSaveBuild = taskCount();
    try {
        vscode.window.showQuickPick = async (...args) => {
            pickStarted();
            await groupDecision;
            return originalPicker(...args);
        };
        const firstSave = fireSaved(ambiguousPath);
        await visiblePicker;
        const buildWithNewFile = commands.get('project.buildAndDownload')();
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.strictEqual(taskCount(), beforeFirstSaveBuild, 'build must wait for the first-save group choice');
        confirmGroup();
        await firstSave;
        await waitForTaskCount(beforeFirstSaveBuild + 1);
        assert.strictEqual(await groupForFile('auto_ambiguous.c'), 'Board & IO');
        finishTask();
        await waitForTaskCount(beforeFirstSaveBuild + 2);
        finishTask();
        await buildWithNewFile;
    } finally {
        confirmGroup();
        vscode.window.showQuickPick = originalPicker;
    }
    await waitForReference('auto_ambiguous.c');
    quickPickSelection = undefined;
    assert.strictEqual(await groupForFile('auto_ambiguous.c'), 'Board & IO',
        'the first file in a directory shared by groups should use the selected group');
    assert.strictEqual(events.filter((value) => value === 'quickPick').length, quickPicksBeforeMapping + 1,
        'a directory shared by groups should ask once for its default group');
    assert.ok(state.has('KeilAssistant.AutoAdd.DirectoryMappings'),
        'the selected directory-to-group mapping should be remembered in workspace state');

    const failedImport = path.join(sourceDir, 'unsaved_membership.c');
    fs.writeFileSync(failedImport, '');
    await fireCreated(failedImport);
    const renameBeforeFailure = fs.renameSync;
    const tasksBeforeFailure = taskCount();
    try {
        fs.renameSync = (from, to) => {
            if (to === projectPath) { throw new Error('test project write failed'); }
            return renameBeforeFailure(from, to);
        };
        const failingSave = fireSaved(failedImport);
        await Promise.all([failingSave, commands.get('project.rebuildAndDownload')()]);
    } finally { fs.renameSync = renameBeforeFailure; }
    assert.strictEqual(taskCount(), tasksBeforeFailure, 'a failed pending file addition must stop build and flash');
    assert.strictEqual(referenceCount('unsaved_membership.c'), 0);

    const rememberedPath = path.join(sourceDir, 'auto_remembered.c');
    const quickPicksBeforeRemembered = events.filter((value) => value === 'quickPick').length;
    fs.writeFileSync(rememberedPath, '');
    await fireCreated(rememberedPath);
    fs.writeFileSync(rememberedPath, 'void auto_remembered(void) {}\n');
    await fireSaved(rememberedPath);
    await waitForReference('auto_remembered.c');
    assert.strictEqual(await groupForFile('auto_remembered.c'), 'Board & IO',
        'subsequent files in the same directory should use the remembered group');
    assert.strictEqual(events.filter((value) => value === 'quickPick').length, quickPicksBeforeRemembered,
        'a remembered directory mapping should not ask again');

    const batchPaths = ['auto_batch_one.c', 'auto_batch_two.c'].map((name) => path.join(sourceDir, name));
    for (const filePath of batchPaths) { fs.writeFileSync(filePath, ''); }
    await fireCreated(...batchPaths);
    for (const filePath of batchPaths) { fs.writeFileSync(filePath, `void ${path.parse(filePath).name}(void) {}\n`); }
    await Promise.all(batchPaths.map((filePath) => fireSaved(filePath)));
    for (const filePath of batchPaths) {
        await waitForReference(path.basename(filePath));
        assert.strictEqual(referenceCount(path.basename(filePath)), 1,
            'concurrent first saves should each produce one project reference');
        assert.strictEqual(await groupForFile(path.basename(filePath)), 'Board & IO');
    }

    const groupedHeaderPath = path.join(testRoot, 'Core', 'Inc', 'board.h');
    fs.mkdirSync(path.dirname(groupedHeaderPath), { recursive: true });
    fs.writeFileSync(groupedHeaderPath, '#pragma once\n');
    dialogSelection = vscode.Uri.file(groupedHeaderPath);
    await commands.get('project.addFileToGroup')(createdGroup);
    const groupAfterAdd = provider.getChildren(provider.getChildren(projects[0])[0])
        .find((item) => item.label === 'Board & IO');
    assert.ok(provider.getChildren(groupAfterAdd).some((item) => item.label === 'board.h'),
        'adding a header from the Keil group should refresh the tree');

    const autoHeaderPath = path.join(testRoot, 'Core', 'Inc', 'auto_header.h');
    const quickPicksBeforeHeader = events.filter((value) => value === 'quickPick').length;
    fs.writeFileSync(autoHeaderPath, '');
    await fireCreated(autoHeaderPath);
    fs.writeFileSync(autoHeaderPath, '#pragma once\n');
    await fireSaved(autoHeaderPath);
    assert.strictEqual(referenceCount('auto_header.h'), 0,
        'new headers should not be added to Keil groups automatically');
    assert.strictEqual(events.filter((value) => value === 'quickPick').length, quickPicksBeforeHeader);

    const unsupportedAutoPath = path.join(testRoot, 'Core', 'Inc', 'auto_notes.txt');
    fs.writeFileSync(unsupportedAutoPath, 'notes\n');
    await fireCreated(unsupportedAutoPath);
    await fireSaved(unsupportedAutoPath);
    assert.strictEqual(referenceCount('auto_notes.txt'), 0,
        'non-Keil file types should not be added automatically');

    dialogSelection = vscode.Uri.file(existingStartupPath);
    await commands.get('project.addFileToGroup')(groupAfterAdd);
    assert.ok(events.some((value) => value.includes('startup_stm32f103xe.s 已在 Target 1 / Application 分组中')),
        'an existing startup assembly file should identify its original group');

    const secondStartupPath = path.join(projectDir, 'startup_extra.S');
    const assemblerPath = path.join(projectDir, 'board.asm');
    const hppPath = path.join(testRoot, 'Core', 'Cpp', 'board.hpp');
    fs.mkdirSync(path.dirname(hppPath), { recursive: true });
    fs.writeFileSync(secondStartupPath, '; second assembly file\n');
    fs.writeFileSync(assemblerPath, '; assembly file\n');
    fs.writeFileSync(hppPath, '#pragma once\n');
    dialogSelections = [secondStartupPath, assemblerPath, hppPath].map(vscode.Uri.file);
    const savesBeforeBatch = events.filter((value) => value === 'save').length;
    await commands.get('project.addFileToGroup')(groupAfterAdd);
    dialogSelections = undefined;
    assert.strictEqual(lastOpenDialogOptions.canSelectMany, true,
        'the Keil group file picker should allow multiple files');
    assert.ok(Object.values(lastOpenDialogOptions.filters).some((extensions) => extensions.includes('s')),
        'the file picker should allow assembly sources');
    assert.strictEqual(events.filter((value) => value === 'save').length, savesBeforeBatch + 1,
        'one multi-file action should save VS Code files once');
    const afterBatchXml = fs.readFileSync(projectPath, 'utf8');
    for (const file of [secondStartupPath, assemblerPath, hppPath]) {
        assert.ok(afterBatchXml.includes(`<FileName>${path.basename(file)}</FileName>`),
            `${path.basename(file)} should be added in the same action`);
    }
    assert.ok(afterBatchXml.replace(/\\/g, '/').includes(path.relative(projectDir, path.dirname(hppPath)).replace(/\\/g, '/')),
        'adding an HPP file should add its directory to IncludePath');
    assert.ok(events.some((value) => value.includes('新增 3 个，已存在 0 个')),
        'multi-file addition should report the number added');

    const cppPathToAdd = path.join(testRoot, 'Core', 'Cpp', 'feature.cpp');
    const libraryPath = path.join(projectDir, 'peripheral.lib');
    const unsupportedPath = path.join(projectDir, 'notes.txt');
    fs.writeFileSync(cppPathToAdd, 'void feature() {}\n');
    fs.writeFileSync(libraryPath, 'test library\n');
    fs.writeFileSync(unsupportedPath, 'not a Keil source\n');
    quickPickSelection = (choice) => choice.label === 'Board & IO';
    await commands.get('project.addFile')(vscode.Uri.file(cppPathToAdd),
        [cppPathToAdd, libraryPath, unsupportedPath].map(vscode.Uri.file));
    quickPickSelection = undefined;
    const afterExplorerBatch = fs.readFileSync(projectPath, 'utf8');
    assert.ok(afterExplorerBatch.includes('<FileName>feature.cpp</FileName>'));
    assert.ok(afterExplorerBatch.includes('<FileName>peripheral.lib</FileName>'));
    assert.ok(!afterExplorerBatch.includes('<FileName>notes.txt</FileName>'));
    assert.ok(events.some((value) => value.includes('新增 2 个，已存在 0 个') && value.includes('跳过 1 个')),
        'Explorer multi-selection should add supported files and report skipped files');

    const paletteSourcePath = path.join(testRoot, 'Core', 'Src', 'palette.c');
    const paletteHeaderPath = path.join(testRoot, 'Core', 'MoreHeaders', 'palette.hxx');
    fs.mkdirSync(path.dirname(paletteHeaderPath), { recursive: true });
    fs.writeFileSync(paletteSourcePath, 'void palette(void) {}\n');
    fs.writeFileSync(paletteHeaderPath, '#pragma once\n');
    dialogSelections = [paletteSourcePath, paletteHeaderPath].map(vscode.Uri.file);
    quickPickSelection = (choice) => choice.label === 'Board & IO';
    await commands.get('project.addFile')();
    quickPickSelection = undefined;
    dialogSelections = undefined;
    assert.strictEqual(lastOpenDialogOptions.canSelectMany, true,
        'Command Palette add-file should open a multi-select file picker');
    const afterPaletteBatch = fs.readFileSync(projectPath, 'utf8');
    assert.ok(afterPaletteBatch.includes('<FileName>palette.c</FileName>'));
    assert.ok(afterPaletteBatch.includes('<FileName>palette.hxx</FileName>'));

    const secondHeaderPath = path.join(testRoot, 'Core', 'Inc', 'board2.h');
    fs.writeFileSync(secondHeaderPath, '#pragma once\n');
    dialogSelection = vscode.Uri.file(secondHeaderPath);
    quickPickSelection = (choice) => choice.label === 'Board & IO';
    await commands.get('project.addFileToGroup')();
    quickPickSelection = undefined;
    const groupWithSecondHeader = provider.getChildren(provider.getChildren(projects[0])[0])
        .find((item) => item.label === 'Board & IO');
    assert.ok(provider.getChildren(groupWithSecondHeader).some((item) => item.label === 'board2.h'),
        'command palette add-file should choose a group');
    quickPickSelection = (choice) => choice.label === 'board2.h';
    await commands.get('project.removeFile')();
    quickPickSelection = undefined;
    const groupWithoutSecondHeader = provider.getChildren(provider.getChildren(projects[0])[0])
        .find((item) => item.label === 'Board & IO');
    assert.ok(!provider.getChildren(groupWithoutSecondHeader).some((item) => item.label === 'board2.h'),
        'command palette remove-file should choose a Keil reference');
    assert.ok(fs.existsSync(secondHeaderPath), 'command palette removal must keep the disk file');

    const vscodeHeaderPath = path.join(testRoot, 'Core', 'Headers2', 'palette.h');
    fs.mkdirSync(path.dirname(vscodeHeaderPath), { recursive: true });
    fs.writeFileSync(vscodeHeaderPath, '#pragma once\n');
    await commands.get('project.addFile')(vscode.Uri.file(vscodeHeaderPath));
    const expectedInclude = path.relative(projectDir, path.dirname(vscodeHeaderPath)).replace(/\\/g, '/');
    assert.ok(fs.readFileSync(projectPath, 'utf8').replace(/\\/g, '/').includes(expectedInclude),
        'adding a header from VS Code should also add its directory to the Keil IncludePath');

    const application = provider.getChildren(targetWithGroup).find((item) => item.label === 'Application');
    const newSource = provider.getChildren(application).find((item) => item.label === 'new.c');
    assert.ok(newSource, 'source to remove should be visible in the Keil tree');
    await commands.get('project.removeFile')(newSource);
    const targetAfterRemoval = provider.getChildren(projects[0])[0];
    const applicationAfterRemoval = provider.getChildren(targetAfterRemoval).find((item) => item.label === 'Application');
    assert.ok(!provider.getChildren(applicationAfterRemoval).some((item) => item.label === 'new.c'),
        'removed Keil reference should disappear after reload');
    assert.ok(fs.existsSync(newSourcePath), 'removing a Keil reference must not delete the source file');
    assert.ok(!fs.readFileSync(projectPath, 'utf8').includes('<FileName>new.c</FileName>'),
        'removed source should be absent from .uvprojx');

    const oldTarget = provider.getChildren(projects[0])[0];
    const originalRead = projects[0].uvprjFile.Read;
    projects[0].uvprjFile.Read = () => '<Project><Targets>';
    try {
        await assert.rejects(() => projects[0].reload(),
            'an incomplete Keil save should fail without clearing the loaded target');
    } finally {
        projects[0].uvprjFile.Read = originalRead;
    }
    assert.strictEqual(provider.getChildren(projects[0])[0], oldTarget,
        'reload failure must preserve the previously loaded project tree');
    await projects[0].reload();

    async function waitForGroup(groupName) {
        for (let attempt = 0; attempt < 50; attempt++) {
            const currentTarget = provider.getChildren(projects[0])[0];
            if (provider.getChildren(currentTarget).some((item) => item.label === groupName)) { return; }
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error(`The project watcher missed an atomic save adding ${groupName}`);
    }
    function atomicGroupSave(groupName) {
        const current = fs.readFileSync(projectPath, 'utf8');
        const updated = current.replace('</Groups>', `<Group><GroupName>${groupName}</GroupName></Group></Groups>`);
        const temporary = `${projectPath}.tmp`;
        fs.writeFileSync(temporary, updated);
        fs.renameSync(temporary, projectPath);
    }
    atomicGroupSave('Watched One');
    await waitForGroup('Watched One');
    atomicGroupSave('Watched Two');
    await waitForGroup('Watched Two');

    await commands.get('project.build')();
    const taskAtProjectClose = latestTask;
    await commands.get('project.close')(projects[0]);
    projects[0].close();
    latestTask = undefined;
    const savesBeforeF7 = events.filter((value) => value === 'save').length;
    await commands.get('project.build')();
    await commands.get('project.rebuild')();
    assert.strictEqual(contextKeys.get('keilAssistant.hasActiveTarget'), false);
    assert.strictEqual(events.filter((value) => value === 'save').length, savesBeforeF7);
    assert.strictEqual(latestTask, undefined, 'F7 should not build a closed project');
    dialogSelection = vscode.Uri.file(projectPath);
    await commands.get('explorer.open')();
    const reopenedProject = provider.getChildren()[0];
    const countBeforeReopenBuild = taskCount();
    await commands.get('project.build')();
    assert.strictEqual(taskCount(), countBeforeReopenBuild,
        'closing and reopening a project must not overlap its still-running build');
    finishTask(taskAtProjectClose);
    await commands.get('project.build')();
    assert.strictEqual(taskCount(), countBeforeReopenBuild + 1,
        'task completion should release the lock after project close and reopen');
    finishTask();
    await commands.get('project.close')(reopenedProject);
    assert.strictEqual(statusItems[0].command, 'explorer.open');
    assert.ok(statusItems.slice(1).every((item) => !item.visible));

    const secondPath = path.join(testRoot, 'Second.uvprojx');
    const secondXml = fs.readFileSync(projectPath, 'utf8')
        .replace(/<VariousControls>[\s\S]*?<\/VariousControls>/, '')
        .replace(/<Groups>[\s\S]*?<\/Groups>/, '');
    fs.writeFileSync(secondPath, secondXml);
    dialogSelection = vscode.Uri.file(secondPath);
    await commands.get('explorer.open')();
    const secondProject = provider.getChildren()[0];
    assert.strictEqual(secondProject.uvprjFile.path, secondPath,
        'projects with omitted controls and groups should still load');
    assert.deepStrictEqual(provider.getChildren(provider.getChildren(secondProject)[0]), [],
        'a Keil target with no Groups element should show an empty group list');
    await commands.get('project.createGroup')(provider.getChildren(secondProject)[0]);
    assert.ok(provider.getChildren(provider.getChildren(secondProject)[0]).some((item) => item.label === 'Board & IO'),
        'new group creation should work when the Groups element was absent');
    const updatedCpp = JSON.parse(fs.readFileSync(cppPath, 'utf8'));
    const configNames = updatedCpp.configurations.map((item) => item.name);
    assert.ok(configNames.includes('Projects/Board/MDK-ARM/Project.uvprojx: Target 1'));
    assert.ok(configNames.includes('Second.uvprojx: Target 1'));
    assert.strictEqual(new Set(configNames).size, configNames.length,
        'same-named targets in separate projects need separate IntelliSense configurations');

    dialogSelection = vscode.Uri.file(projectPath);
    await commands.get('explorer.open')();
    assert.strictEqual(provider.getChildren().length, 2, 'two projects should be available for command palette selection');
    quickPickSelection = (choice) => choice.project?.uvprjFile.path === projectPath &&
        choice.target?.targetName === 'Target 1';
    await commands.get('project.selectActiveTarget')();
    assert.ok(statusItems[0].tooltip.includes(projectPath), 'status bar should show the selected project');
    quickPickSelection = (choice) => choice.project?.uvprjFile.path === secondPath &&
        choice.target?.targetName === 'Target 1';
    await commands.get('project.selectActiveTarget')();
    assert.ok(statusItems[0].tooltip.includes(secondPath), 'the selected project should update the status bar');
    await waitForCpp('Second.uvprojx: Target 1');
    quickPickSelection = undefined;
    const multiProjectAutoPath = path.join(sourceDir, 'auto_with_two_projects.c');
    const quickPicksBeforeMultiProject = events.filter((value) => value === 'quickPick').length;
    fs.writeFileSync(multiProjectAutoPath, '');
    await fireCreated(multiProjectAutoPath);
    fs.writeFileSync(multiProjectAutoPath, 'void auto_with_two_projects(void) {}\n');
    await fireSaved(multiProjectAutoPath);
    await waitForReference('auto_with_two_projects.c');
    assert.strictEqual(await groupForFile('auto_with_two_projects.c'), 'Board & IO');
    assert.strictEqual(events.filter((value) => value === 'quickPick').length, quickPicksBeforeMultiProject,
        'a remembered directory mapping should resolve the correct project when two are open');
    assert.ok(!fs.readFileSync(secondPath, 'utf8').includes('<FileName>auto_with_two_projects.c</FileName>'));

    const mappingKey = Object.keys(state.get('KeilAssistant.AutoAdd.DirectoryMappings'))
        .find((folderPath) => folderPath.toLowerCase() === path.resolve(sourceDir).toLowerCase());
    assert.ok(mappingKey, 'an ambiguous directory should have a remembered mapping to forget');
    quickPickSelection = (choice) => choice.label === mappingKey;
    await commands.get('project.forgetAutoAddFolder')();
    quickPickSelection = undefined;
    assert.ok(!Object.prototype.hasOwnProperty.call(state.get('KeilAssistant.AutoAdd.DirectoryMappings'), mappingKey),
        'forgetting a folder should remove its remembered Keil destination');
    const afterForgetPath = path.join(sourceDir, 'auto_after_forget.c');
    const quickPicksBeforeForgetRetry = events.filter((value) => value === 'quickPick').length;
    quickPickSelection = (choice) => choice.label === 'Board & IO' || choice.group?.label === 'Board & IO';
    fs.writeFileSync(afterForgetPath, '');
    await fireCreated(afterForgetPath);
    fs.writeFileSync(afterForgetPath, 'void auto_after_forget(void) {}\n');
    await fireSaved(afterForgetPath);
    await waitForReference('auto_after_forget.c');
    quickPickSelection = undefined;
    assert.strictEqual(await groupForFile('auto_after_forget.c'), 'Board & IO');
    assert.strictEqual(events.filter((value) => value === 'quickPick').length, quickPicksBeforeForgetRetry + 1,
        'a forgotten ambiguous folder should ask for its group again on the next new file');
    quickPickSelection = (choice) => typeof choice === 'string' || choice.project?.uvprjFile.path === secondPath;
    await commands.get('project.active')();
    await commands.get('project.switch')();
    quickPickSelection = (choice) => choice.project?.uvprjFile.path === projectPath;
    await commands.get('project.close')();
    assert.deepStrictEqual(provider.getChildren().map((project) => project.uvprjFile.path), [secondPath],
        'command palette close should remove the selected project only');
    quickPickSelection = undefined;

    const staleMappingPath = path.join(sourceDir, 'auto_mapped_project_closed.c');
    const warningsBeforeStaleMapping = events.filter((value) => value.startsWith('warning:')).length;
    fs.writeFileSync(staleMappingPath, 'void auto_mapped_project_closed(void) {}\n');
    await fireCreated(staleMappingPath);
    await fireSaved(staleMappingPath);
    assert.strictEqual(referenceCount('auto_mapped_project_closed.c'), 0,
        'a remembered folder must not be redirected to another open project');
    assert.ok(!fs.readFileSync(secondPath, 'utf8').includes('<FileName>auto_mapped_project_closed.c</FileName>'));
    assert.strictEqual(events.filter((value) => value.startsWith('warning:')).length,
        warningsBeforeStaleMapping + 1, 'an unavailable remembered destination should be reported');

    vscode.workspace.workspaceFolders = [];
    await commands.get('project.build')();
    assert.strictEqual(latestProcess.options.cwd, path.dirname(secondPath),
        'without a VS Code workspace the Keil process must start in the project directory');
    const processCount = () => events.filter((value) => value === 'process').length;
    const initialProcessCount = processCount();
    await commands.get('project.rebuild')();
    assert.strictEqual(processCount(), initialProcessCount, 'no-workspace build should hold the shared log lock');
    latestProcess.handle.stdout.emit('data', Buffer.from('stdout sample\n'));
    latestProcess.handle.stderr.emit('data', Buffer.from('stderr sample\n'));
    latestProcess.handle.emit('close', 3, null);
    assert.ok(outputLines.join('').includes('stdout sample'));
    assert.ok(outputLines.join('').includes('stderr sample'));
    assert.ok(outputLines.join('').includes('退出码 3'));
    const directDownloadStatuses = events.filter((value) =>
        value.startsWith('status:$(check) Keil 下载阶段 100%：已完成')).length;
    await commands.get('project.download')();
    assert.strictEqual(processCount(), initialProcessCount + 1, 'process close should release the no-workspace task lock');
    const directDownloadProgress = progressRuns[progressRuns.length - 1];
    assert.strictEqual(directDownloadProgress.active, true, 'direct download should show progress');
    latestProcess.handle.emit('close', 0, null);
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(directDownloadProgress.active, true,
        'a fast direct download should keep its completion visible briefly');
    for (let attempt = 0; attempt < 30 && directDownloadProgress.active; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.strictEqual(directDownloadProgress.active, false);
    assert.strictEqual(events.filter((value) =>
        value.startsWith('status:$(check) Keil 下载阶段 100%：已完成')).length,
        directDownloadStatuses + 1, 'direct download should report completion in the status bar');
    assert.ok(!events.some((value) => value.startsWith('info:Keil 下载命令已完成')),
        'direct download should not show a success popup');
    await commands.get('project.download')();
    const failedDownloadProgress = progressRuns[progressRuns.length - 1];
    const failedDownloadLog = path.join(path.dirname(secondPath), '.vscode', 'uv4.log');
    fs.writeFileSync(failedDownloadLog,
        'Load "Objects/Project.axf"\nError: Flash Download failed  -  Target DLL has been cancelled\n');
    latestProcess.handle.emit('close', 0, null);
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(failedDownloadProgress.active, true,
        'failed downloads should keep the percentage visible briefly');
    for (let attempt = 0; attempt < 30 && failedDownloadProgress.active; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.strictEqual(failedDownloadProgress.active, false);
    assert.ok(failedDownloadProgress.reports.some((report) =>
        report.message.includes('阶段 0%：下载失败')));
    assert.ok(!failedDownloadProgress.reports.some((report) => report.message.includes('阶段 100%')),
        'a Keil flash error must not be reported as completed');
    assert.ok(events.some((value) => value.includes('Keil 下载失败（阶段 0%）')));
    assert.ok(!events.some((value) => value.startsWith('error:Keil 下载未完成')),
        'failed downloads should not show a result popup');
    await commands.get('project.build')();
    latestProcess.handle.emit('error', new Error('test process start failure'));
    assert.ok(events.some((value) => value.includes('Keil 编译启动失败：test process start failure')));
    const countAfterProcessError = processCount();
    await commands.get('project.build')();
    assert.strictEqual(processCount(), countAfterProcessError + 1, 'process error should release the no-workspace task lock');
    latestProcess.handle.emit('close', 0, null);
    const targetsBeforeClose = secondProject.getTargets();
    const pendingReload = secondProject.reload();
    await commands.get('project.close')(secondProject);
    await pendingReload;
    assert.strictEqual(secondProject.getTargets(), targetsBeforeClose,
        'an in-progress reload must not attach new targets after the project is closed');

    const c51Path = path.join(testRoot, 'Legacy.uvproj');
    fs.writeFileSync(c51Path, '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Project><Targets><Target><TargetName>C51 Target</TargetName>' +
        '<TargetOption><Target51><C51/></Target51></TargetOption></Target></Targets></Project>');
    dialogSelection = vscode.Uri.file(c51Path);
    await commands.get('explorer.open')();
    const c51Project = provider.getChildren()[0];
    assert.strictEqual(c51Project.uvprjFile.path, c51Path,
        'C51 projects with omitted controls and groups should still load');
    await commands.get('project.createGroup')(provider.getChildren(c51Project)[0]);
    assert.ok(provider.getChildren(provider.getChildren(c51Project)[0]).some((item) => item.label === 'Board & IO'));
    await commands.get('project.close')();
    c51Project.close();
    const noProjectSource = path.join(sourceDir, 'auto_without_open_project.c');
    fs.writeFileSync(noProjectSource, 'void auto_without_open_project(void) {}\n');
    await fireCreated(noProjectSource);
    await fireSaved(noProjectSource);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.strictEqual(provider.getChildren().length, 0);
    assert.strictEqual(referenceCount('auto_without_open_project.c'), 0,
        'automatic addition must not reopen or edit a closed Keil project');
    const workspaceRoot = await testProjectOwnershipAndRestore();
    await testEmptyTargetAndFolderRename(workspaceRoot);
    await testMultiRootProjectSettings(workspaceRoot);
    await testArmCompilerCpu(workspaceRoot);
    await testDownloadToolControls(workspaceRoot);
    await testLanguageModelTools(workspaceRoot);
    await testWorkspaceLauncher(workspaceRoot);
    console.log('Smoke test passed: project ownership and restore, directory imports, target isolation, CPU macros, shortcuts, compile/download and project editing.');
    childProcess.spawn = originalSpawn; // The editor suite opens real Windows file handles in a helper process.
    await require('./test_project_edit').run(extensionRoot);
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
    for (const project of provider?.getChildren() || []) { project.close(); }
    Module._load = originalLoad;
    childProcess.spawn = originalSpawn;
    const resolvedTestRoot = path.resolve(testRoot);
    if (path.dirname(resolvedTestRoot) === scratchParent &&
        path.basename(resolvedTestRoot).startsWith('.keil-assistant-smoke-')) {
        fs.rmSync(testRoot, { recursive: true, force: true });
    }
});
