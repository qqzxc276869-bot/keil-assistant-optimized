const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function run(extensionRoot = path.resolve(__dirname, '..')) {
    const {
        KEIL_LAUNCHER_EXTENSION,
        getLauncherFilePath,
        resolveWorkspaceRootForProject,
        parseKeilLauncherText,
        readKeilLauncherFile,
        ensureKeilLauncherFile,
        findVSCodeExecutable,
        ensureStableLauncherIcon,
        buildWindowsAssociationScript
    } = require(path.join(extensionRoot, 'dist', 'src', 'KeilWorkspaceLauncher'));

    assert.strictEqual(KEIL_LAUNCHER_EXTENSION, '.keilvscode');
    assert.strictEqual(
        getLauncherFilePath('C:\\Projects\\Led\\Project.uvprojx'),
        path.resolve('C:\\Projects\\Led\\Project.keilvscode')
    );
    assert.strictEqual(
        getLauncherFilePath('C:\\Projects\\C51\\Blink.UVPROJ'),
        path.resolve('C:\\Projects\\C51\\Blink.keilvscode')
    );

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keil-launcher-test-'));
    try {
        const flatDir = path.join(root, '3-4按键控制led');
        const flatProject = path.join(flatDir, 'Project.uvprojx');
        fs.mkdirSync(flatDir, { recursive: true });
        fs.writeFileSync(flatProject, '<Project/>');

        const nestedRoot = path.join(root, 'BoardRepo');
        const nestedDir = path.join(nestedRoot, 'Projects', 'Board', 'MDK-ARM');
        const nestedProject = path.join(nestedDir, 'Board.uvprojx');
        fs.mkdirSync(nestedDir, { recursive: true });
        fs.writeFileSync(nestedProject, '<Project/>');

        assert.strictEqual(
            resolveWorkspaceRootForProject(flatProject, [flatDir, nestedRoot]),
            path.resolve(flatDir)
        );
        assert.strictEqual(
            resolveWorkspaceRootForProject(nestedProject, [root, nestedRoot]),
            path.resolve(nestedRoot),
            'deepest matching workspace folder should win'
        );
        assert.strictEqual(
            resolveWorkspaceRootForProject(nestedProject, [flatDir]),
            path.resolve(nestedDir),
            'fallback without enclosing workspace folder should use project directory'
        );

        const flatResult = ensureKeilLauncherFile(flatProject, flatDir);
        assert.strictEqual(flatResult.changed, true);
        assert.strictEqual(flatResult.launcherPath, path.join(flatDir, 'Project.keilvscode'));
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(flatResult.launcherPath, 'utf8')), {
            version: 1,
            folder: '.',
            project: 'Project.uvprojx'
        });
        assert.strictEqual(ensureKeilLauncherFile(flatProject, flatDir).changed, false);

        // Start with nested directory as root, then upgrade when opened from outer root.
        const nestedFirst = ensureKeilLauncherFile(nestedProject, nestedDir);
        assert.strictEqual(nestedFirst.changed, true);
        assert.strictEqual(JSON.parse(fs.readFileSync(nestedFirst.launcherPath, 'utf8')).folder, '.');

        const nestedUpgrade = ensureKeilLauncherFile(nestedProject, nestedRoot);
        assert.strictEqual(nestedUpgrade.changed, true);
        assert.strictEqual(JSON.parse(fs.readFileSync(nestedUpgrade.launcherPath, 'utf8')).folder, '../../..');

        // Reopening from the deeper directory must not downgrade an existing outer workspace root.
        const keepOuter = ensureKeilLauncherFile(nestedProject, nestedDir);
        assert.strictEqual(keepOuter.changed, false);
        assert.strictEqual(JSON.parse(fs.readFileSync(keepOuter.launcherPath, 'utf8')).folder, '../../..');

        // Explicit manual update overwrites folder even if narrower.
        const forceNarrow = ensureKeilLauncherFile(nestedProject, nestedDir, { forceUpdateFolder: true });
        assert.strictEqual(forceNarrow.changed, true);
        assert.strictEqual(JSON.parse(fs.readFileSync(forceNarrow.launcherPath, 'utf8')).folder, '.');

        const parsedNested = readKeilLauncherFile(nestedFirst.launcherPath);
        assert.deepStrictEqual(parsedNested, {
            folderPath: path.resolve(nestedDir),
            projectPath: path.resolve(nestedProject)
        });
        assert.deepStrictEqual(
            parseKeilLauncherText('\uFEFF{"version":1,"folder":"../../..","project":"Board.uvprojx"}', nestedFirst.launcherPath),
            { folderPath: path.resolve(nestedRoot), projectPath: path.resolve(nestedProject) }
        );
        assert.strictEqual(parseKeilLauncherText('{"folder":".","project":"bad.txt"}', nestedFirst.launcherPath), undefined);
        assert.strictEqual(parseKeilLauncherText('{invalid', nestedFirst.launcherPath), undefined);

        // Test VS Code executable discovery and stable icon copying.
        const fakeCodeRoot = path.join(root, 'VSCode');
        const fakeAppRoot = path.join(fakeCodeRoot, '5333c1dd67', 'resources', 'app');
        const fakeCodeExe = path.join(fakeCodeRoot, 'Code.exe');
        fs.mkdirSync(fakeAppRoot, { recursive: true });
        fs.writeFileSync(fakeCodeExe, '');
        assert.strictEqual(
            findVSCodeExecutable({ appRoot: fakeAppRoot, execPath: 'C:\\Program Files\\nodejs\\node.exe', platform: 'win32' }),
            fakeCodeExe
        );
        assert.strictEqual(
            findVSCodeExecutable({ appRoot: fakeAppRoot, execPath: fakeCodeExe, platform: 'linux' }),
            undefined
        );

        const repoIcon = path.join(extensionRoot, 'res', 'icons', 'keil-launcher.ico');
        const repoPng = path.join(extensionRoot, 'res', 'icons', 'keil-launcher.png');
        assert.ok(fs.existsSync(repoIcon), 'keil-launcher.ico must exist in res/icons');
        assert.ok(fs.existsSync(repoPng), 'keil-launcher.png must exist in res/icons');
        const storageDir = path.join(root, 'globalStorage');
        const stableIcon = ensureStableLauncherIcon(repoIcon, storageDir);
        assert.strictEqual(stableIcon, path.join(storageDir, 'keil-launcher.ico'));
        assert.ok(fs.readFileSync(stableIcon).equals(fs.readFileSync(repoIcon)));
        assert.strictEqual(ensureStableLauncherIcon(stableIcon, storageDir), stableIcon);

        if (process.platform === 'win32') {
            const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
            const script = buildWindowsAssociationScript();
            const checkSyntax = [
                "$errors = $null",
                "[void][System.Management.Automation.Language.Parser]::ParseInput($env:KEIL_PS_SCRIPT, [ref]$null, [ref]$errors)",
                "if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }"
            ].join('\n');
            execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', checkSyntax], {
                env: { ...process.env, KEIL_PS_SCRIPT: script },
                windowsHide: true
            });
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
    console.log('Workspace launcher tests passed: .keilvscode generation, outer root preservation, validation, icon & association script.');
}

if (require.main === module) {
    run(process.env.KEIL_ASSISTANT_EXTENSION_ROOT || path.resolve(__dirname, '..'));
}

module.exports = { run };
