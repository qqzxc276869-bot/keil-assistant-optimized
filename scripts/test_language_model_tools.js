const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

function run(extensionRoot = path.resolve(__dirname, '..')) {
    const manifest = JSON.parse(fs.readFileSync(path.join(extensionRoot, 'package.json'), 'utf8'));
    const declaredTools = manifest.contributes.languageModelTools;
    assert.ok(Array.isArray(declaredTools), 'package.json must declare contributes.languageModelTools');
    assert.deepStrictEqual(
        declaredTools.map((tool) => tool.name),
        ['keil_get_project_info', 'keil_build', 'keil_download', 'keil_get_build_log', 'keil_select_target']
    );
    for (const tool of declaredTools) {
        assert.ok(tool.displayName && /[\u3400-\u9fff]/.test(tool.displayName), `${tool.name} needs Chinese displayName`);
        assert.ok(tool.userDescription && /[\u3400-\u9fff]/.test(tool.userDescription), `${tool.name} needs Chinese userDescription`);
        assert.ok(tool.modelDescription && tool.modelDescription.length > 20, `${tool.name} needs modelDescription`);
        assert.ok(tool.toolReferenceName, `${tool.name} needs toolReferenceName`);
        assert.strictEqual(tool.canBeReferencedInPrompt, true);
        assert.strictEqual(tool.inputSchema?.type, 'object');
    }

    const vscodeStub = {
        MarkdownString: class {
            constructor(value) { this.value = value; }
        }
    };
    const originalLoad = Module._load;
    Module._load = function(request, parent, isMain) {
        return request === 'vscode' ? vscodeStub : originalLoad.call(this, request, parent, isMain);
    };

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keil-lm-tools-test-'));
    return (async () => {
        const {
            truncateTailLog,
            readBuildLogSummary,
            extractDownloadStages,
            matchKeilProject,
            matchKeilTarget,
            registerKeilLanguageModelTools
        } = require(path.join(extensionRoot, 'dist', 'src', 'KeilLanguageModelTools'));

        assert.deepStrictEqual(truncateTailLog('hello', 500), { text: 'hello', truncated: false });
        const longText = 'A'.repeat(600) + 'END_MARKER';
        const tail = truncateTailLog(longText, 500);
        assert.strictEqual(tail.truncated, true);
        assert.ok(tail.text.endsWith('END_MARKER'));
        assert.ok(tail.text.includes('已省略前面'));

        const projectDir = path.join(tempDir, 'Demo');
        fs.mkdirSync(path.join(projectDir, '.vscode'), { recursive: true });
        const projectPath = path.join(projectDir, 'Project.uvprojx');
        const logPath = path.join(projectDir, '.vscode', 'uv4.log');
        assert.strictEqual(readBuildLogSummary(logPath, projectDir).exists, false);

        fs.writeFileSync(logPath, [
            'Build started...',
            'User\\main.c(12): error:  #20: identifier "LED" is undefined',
            'User\\main.c(18): warning:  #177-D: variable "x" was declared but never referenced',
            'Erase Done.',
            'Programming Done.',
            'Verify OK.'
        ].join('\n'));
        const summary = readBuildLogSummary(logPath, projectDir);
        assert.strictEqual(summary.exists, true);
        assert.strictEqual(summary.errorCount, 1);
        assert.strictEqual(summary.warningCount, 1);
        assert.strictEqual(summary.diagnostics[0].file, path.resolve(projectDir, 'User', 'main.c'));
        assert.strictEqual(summary.diagnostics[0].line, 12);
        assert.strictEqual(summary.diagnostics[0].code, '#20');

        assert.deepStrictEqual(extractDownloadStages(summary.log), {
            eraseDone: true,
            programmingDone: true,
            verifyOk: true,
            flashError: undefined
        });
        assert.strictEqual(
            extractDownloadStages('Load "Objects\\App.axf"\nError: Flash Download failed - Target DLL has been cancelled').flashError,
            'Error: Flash Download failed - Target DLL has been cancelled'
        );

        const projects = [
            { label: 'App', uvprjFile: { path: path.join(tempDir, 'A', 'App.uvprojx') } },
            { label: 'App', uvprjFile: { path: path.join(tempDir, 'B', 'App.uvprojx') } },
            { label: 'Boot', uvprjFile: { path: path.join(tempDir, 'Boot', 'Boot.uvprojx') } }
        ];
        assert.throws(() => matchKeilProject([], undefined), /未打开任何 Keil 工程/);
        assert.strictEqual(matchKeilProject(projects, projects[2]), projects[2]);
        assert.strictEqual(matchKeilProject(projects, projects[0], 'Boot'), projects[2]);
        assert.strictEqual(matchKeilProject(projects, projects[0], path.join('B', 'App.uvprojx')), projects[1]);
        assert.throws(() => matchKeilProject(projects, projects[0], 'App'), /匹配到多个同名 Keil 工程/);
        assert.throws(() => matchKeilProject(projects, projects[0], 'Missing'), /找不到匹配的 Keil 工程/);

        const targets = [{ targetName: 'Debug' }, { targetName: 'Release' }];
        assert.strictEqual(matchKeilTarget(targets, targets[1], 'App'), targets[1]);
        assert.strictEqual(matchKeilTarget(targets, targets[0], 'App', 'release'), targets[1]);
        assert.throws(() => matchKeilTarget(targets, targets[0], 'App', 'Other'), /可用目标：Debug, Release/);

        const hostCalls = [];
        const host = {
            waitForReady: async () => { hostCalls.push('waitForReady'); },
            getProjectsInfo: async (project, includeFiles) => {
                hostCalls.push(['getProjectsInfo', project, includeFiles]);
                return [{
                    name: 'Project',
                    projectPath,
                    isActiveProject: true,
                    activeTargetName: 'Target 1',
                    buildLogPath: logPath,
                    targets: [{
                        name: 'Target 1',
                        isActiveTarget: true,
                        toolchain: 'Keil MDK (Arm Compiler 5)',
                        device: 'STM32F103C8',
                        includePaths: [path.join(projectDir, 'User')],
                        defines: ['STM32F10X_MD']
                    }]
                }];
            },
            resolveProjectTarget: async (project, target) => {
                hostCalls.push(['resolveProjectTarget', project, target]);
                return {
                    projectName: 'Project',
                    projectPath,
                    targetName: target || 'Target 1',
                    buildLogPath: logPath,
                    downloadTool: {
                        mode: 'debug',
                        driver: 'STLink\\ST-LINKIII-KEIL_SWO.dll',
                        driverLabel: 'ST-Link',
                        autoDetect: true,
                        usbStatus: 'USB 已连接'
                    }
                };
            },
            buildTarget: async (project, target, rebuild) => {
                hostCalls.push(['buildTarget', project, target, rebuild]);
                return {
                    success: false,
                    mode: rebuild ? 'rebuild' : 'build',
                    projectName: 'Project',
                    projectPath,
                    targetName: target || 'Target 1',
                    logPath,
                    logUpdated: true
                };
            },
            downloadTarget: async (project, target, options) => {
                hostCalls.push(['downloadTarget', project, target, options]);
                return {
                    success: true,
                    projectName: 'Project',
                    projectPath,
                    targetName: target || 'Target 1',
                    logPath,
                    logUpdated: true,
                    buildSucceeded: options?.buildBeforeDownload ? true : undefined,
                    driverLabel: 'ST-Link'
                };
            },
            selectTargetAndTool: async (project, target, downloadTool) => {
                hostCalls.push(['selectTargetAndTool', project, target, downloadTool]);
                return {
                    projectName: 'Project',
                    projectPath,
                    targetName: target || 'Target 1',
                    downloadTool: {
                        mode: 'debug',
                        driver: 'Segger\\JL2CM3.dll',
                        driverLabel: downloadTool || 'J-Link',
                        autoDetect: false,
                        usbStatus: 'USB 已连接'
                    }
                };
            }
        };

        assert.deepStrictEqual(
            registerKeilLanguageModelTools({ subscriptions: [] }, host, {}),
            [],
            'missing vscode.lm.registerTool should skip cleanly on older VS Code'
        );

        const registered = new Map();
        const subscriptions = [];
        class FakeTextPart { constructor(value) { this.value = value; } }
        class FakeToolResult { constructor(content) { this.content = content; } }
        const disposables = registerKeilLanguageModelTools({ subscriptions }, host, {
            lm: {
                registerTool(name, tool) {
                    registered.set(name, tool);
                    return { disposed: false, dispose() { this.disposed = true; } };
                }
            },
            LanguageModelTextPart: FakeTextPart,
            LanguageModelToolResult: FakeToolResult
        });
        assert.strictEqual(disposables.length, 5);
        assert.strictEqual(subscriptions.length, 5);

        const infoRes = await registered.get('keil_get_project_info').invoke({ input: { includeFiles: false } });
        const infoPayload = JSON.parse(infoRes.content[0].value);
        assert.strictEqual(infoPayload.loadedProjectCount, 1);
        assert.strictEqual(infoPayload.projects[0].targets[0].device, 'STM32F103C8');

        const buildPrep = await registered.get('keil_build').prepareInvocation({ input: { rebuild: true } });
        assert.ok(buildPrep.invocationMessage.includes('重新编译'));
        assert.strictEqual(buildPrep.confirmationMessages, undefined);
        const buildRes = await registered.get('keil_build').invoke({ input: { rebuild: true } });
        const buildPayload = JSON.parse(buildRes.content[0].value);
        assert.strictEqual(buildPayload.success, false);
        assert.strictEqual(buildPayload.mode, 'rebuild');
        assert.strictEqual(buildPayload.errorCount, 1);
        assert.strictEqual(buildPayload.diagnostics.length, 2);

        const dlPrep = await registered.get('keil_download').prepareInvocation({ input: { buildBeforeDownload: true } });
        assert.ok(dlPrep.confirmationMessages && dlPrep.confirmationMessages.title.includes('确认'));
        assert.ok(dlPrep.confirmationMessages.message.value.includes('ST-Link'));
        const dlRes = await registered.get('keil_download').invoke({ input: { buildBeforeDownload: true } });
        const dlPayload = JSON.parse(dlRes.content[0].value);
        assert.strictEqual(dlPayload.success, true);
        assert.strictEqual(dlPayload.stages.verifyOk, true);
        assert.strictEqual(dlPayload.buildSucceeded, true);

        const logRes = await registered.get('keil_get_build_log').invoke({ input: { maxChars: 600 } });
        const logPayload = JSON.parse(logRes.content[0].value);
        assert.strictEqual(logPayload.exists, true);
        assert.strictEqual(logPayload.errorCount, 1);

        const selRes = await registered.get('keil_select_target').invoke({
            input: { target: 'Target 1', downloadTool: 'J-Link' }
        });
        const selPayload = JSON.parse(selRes.content[0].value);
        assert.strictEqual(selPayload.downloadTool.driverLabel, 'J-Link');
    })().finally(() => {
        Module._load = originalLoad;
        fs.rmSync(tempDir, { recursive: true, force: true });
    }).then(() => {
        console.log('Language model tool tests passed: manifest, project/target matching, diagnostics, download confirmation.');
    });
}

if (require.main === module) {
    run(process.env.KEIL_ASSISTANT_EXTENSION_ROOT || path.resolve(__dirname, '..')).catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
}

module.exports = { run };
