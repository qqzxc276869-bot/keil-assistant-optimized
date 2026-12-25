import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';

export const KEIL_LAUNCHER_EXTENSION = '.keilvscode';
export const KEIL_LAUNCHER_PROGID = 'KeilAssistant.ProjectLauncher';
export const KEIL_LAUNCHER_DESCRIPTION = 'Keil VS Code 工程入口';
export const KEIL_LAUNCHER_LANGUAGE_ID = 'keil-vscode-launcher';

export interface KeilLauncherTarget {
    folderPath: string;
    projectPath: string;
}

export interface EnsureLauncherResult {
    launcherPath: string;
    changed: boolean;
}

function normalizedPathKey(targetPath: string): string {
    const resolved = path.resolve(targetPath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function toPosixRelative(fromDir: string, targetPath: string): string {
    const relative = path.relative(path.resolve(fromDir), path.resolve(targetPath)).replace(/\\/g, '/');
    return relative || '.';
}

function isPathAtOrUnder(targetPath: string, parentDir: string): boolean {
    const relative = path.relative(normalizedPathKey(parentDir), normalizedPathKey(targetPath));
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function isStrictAncestor(parentDir: string, childDir: string): boolean {
    const relative = path.relative(normalizedPathKey(parentDir), normalizedPathKey(childDir));
    return !!relative && relative !== '.' && relative !== '..' &&
        !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function isExistingDirectory(targetPath: string): boolean {
    try {
        return fs.statSync(targetPath).isDirectory();
    } catch (error) {
        return false;
    }
}

export function isKeilLauncherFile(filePath: string): boolean {
    return path.extname(filePath).toLowerCase() === KEIL_LAUNCHER_EXTENSION;
}

export function getLauncherFilePath(uvprojPath: string): string {
    const resolved = path.resolve(uvprojPath);
    const parsed = path.parse(resolved);
    return path.join(parsed.dir, `${parsed.name}${KEIL_LAUNCHER_EXTENSION}`);
}

export function resolveWorkspaceRootForProject(uvprojPath: string, workspaceFolders: readonly string[]): string {
    const resolvedProject = path.resolve(uvprojPath);
    let bestMatch: string | undefined;
    for (const folder of workspaceFolders) {
        const resolvedFolder = path.resolve(folder);
        if (isPathAtOrUnder(resolvedProject, resolvedFolder) &&
            (!bestMatch || resolvedFolder.length > bestMatch.length)) {
            bestMatch = resolvedFolder;
        }
    }
    return bestMatch || path.dirname(resolvedProject);
}

export function parseKeilLauncherText(text: string, launcherPath: string): KeilLauncherTarget | undefined {
    const input = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
    let parsed: unknown;
    try {
        parsed = JSON.parse(input);
    } catch (error) {
        return undefined;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return undefined;
    }
    const candidate = parsed as { folder?: unknown; project?: unknown };
    if (typeof candidate.folder !== 'string' || !candidate.folder.trim() ||
        typeof candidate.project !== 'string' || !candidate.project.trim()) {
        return undefined;
    }
    const launcherDir = path.dirname(path.resolve(launcherPath));
    const folderPath = path.resolve(launcherDir, candidate.folder.trim());
    const projectPath = path.resolve(launcherDir, candidate.project.trim());
    if (!/\.uvprojx?$/i.test(projectPath)) {
        return undefined;
    }
    return { folderPath, projectPath };
}

export function readKeilLauncherFile(launcherPath: string): KeilLauncherTarget | undefined {
    try {
        return parseKeilLauncherText(fs.readFileSync(launcherPath, 'utf8'), launcherPath);
    } catch (error) {
        return undefined;
    }
}

export function ensureKeilLauncherFile(
    uvprojPath: string,
    workspaceRoot: string,
    options?: { forceUpdateFolder?: boolean }
): EnsureLauncherResult {
    const resolvedProject = path.resolve(uvprojPath);
    const resolvedWorkspaceRoot = path.resolve(workspaceRoot);
    const launcherPath = getLauncherFilePath(resolvedProject);
    const launcherDir = path.dirname(launcherPath);

    let targetFolder = resolvedWorkspaceRoot;
    let existingText: string | undefined;
    if (fs.existsSync(launcherPath)) {
        existingText = fs.readFileSync(launcherPath, 'utf8');
        if (!options?.forceUpdateFolder) {
            const existing = parseKeilLauncherText(existingText, launcherPath);
            if (existing &&
                normalizedPathKey(existing.projectPath) === normalizedPathKey(resolvedProject) &&
                isExistingDirectory(existing.folderPath) &&
                !isStrictAncestor(resolvedWorkspaceRoot, existing.folderPath)) {
                targetFolder = existing.folderPath;
            }
        }
    }

    const content = JSON.stringify({
        version: 1,
        folder: toPosixRelative(launcherDir, targetFolder),
        project: toPosixRelative(launcherDir, resolvedProject)
    }, undefined, 4) + '\n';

    if (existingText === content) {
        return { launcherPath, changed: false };
    }
    fs.writeFileSync(launcherPath, content, 'utf8');
    return { launcherPath, changed: true };
}

const IDE_EXECUTABLE_NAMES = ['Code.exe', 'Code - Insiders.exe', 'VSCodium.exe', 'Cursor.exe'];

export function findVSCodeExecutable(options?: {
    appRoot?: string;
    execPath?: string;
    platform?: string;
}): string | undefined {
    if ((options?.platform ?? process.platform) !== 'win32') {
        return undefined;
    }
    const candidates: string[] = [];
    const execPath = options?.execPath;
    if (execPath && IDE_EXECUTABLE_NAMES.some((name) => name.toLowerCase() === path.basename(execPath).toLowerCase())) {
        candidates.push(execPath);
    }
    const searchRoots = [options?.appRoot, execPath ? path.dirname(execPath) : undefined]
        .filter((value): value is string => !!value);
    for (const root of searchRoots) {
        let current = path.resolve(root);
        for (let depth = 0; depth < 5; depth++) {
            for (const executable of IDE_EXECUTABLE_NAMES) {
                candidates.push(path.join(current, executable));
            }
            const parent = path.dirname(current);
            if (parent === current) { break; }
            current = parent;
        }
    }
    for (const candidate of new Set(candidates)) {
        try {
            if (fs.statSync(candidate).isFile()) {
                return candidate;
            }
        } catch (error) { /* Ignore non-existent candidate locations. */ }
    }
    return undefined;
}

export function ensureStableLauncherIcon(sourceIconPath: string, globalStoragePath?: string): string | undefined {
    try {
        if (!fs.statSync(sourceIconPath).isFile()) {
            return undefined;
        }
    } catch (error) {
        return undefined;
    }
    if (!globalStoragePath) {
        return sourceIconPath;
    }
    const targetIconPath = path.join(path.resolve(globalStoragePath), 'keil-launcher.ico');
    try {
        const sourceBytes = fs.readFileSync(sourceIconPath);
        if (fs.existsSync(targetIconPath)) {
            const existingBytes = fs.readFileSync(targetIconPath);
            if (existingBytes.equals(sourceBytes)) {
                return targetIconPath;
            }
        }
        fs.mkdirSync(path.dirname(targetIconPath), { recursive: true });
        fs.writeFileSync(targetIconPath, sourceBytes);
        return targetIconPath;
    } catch (error) {
        return sourceIconPath;
    }
}

export function buildWindowsAssociationScript(): string {
    return [
        "$ErrorActionPreference = 'Stop'",
        "$classes = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Software\\Classes')",
        "$ext = $env:KEIL_LAUNCHER_EXT",
        "$progId = $env:KEIL_LAUNCHER_PROGID",
        "$desc = $env:KEIL_LAUNCHER_DESC",
        "$icon = $env:KEIL_LAUNCHER_ICON",
        "$codeExe = $env:KEIL_LAUNCHER_CODE_EXE",
        "$openIcon = '\"' + $codeExe + '\"'",
        "$openCmd = '\"' + $codeExe + '\" \"%1\"'",
        "function Get-DefaultValue($root, $subKey) {",
        "    $k = $root.OpenSubKey($subKey, $false)",
        "    if ($null -eq $k) { return $null }",
        "    try { return $k.GetValue('', $null) } finally { $k.Dispose() }",
        "}",
        "function Get-NamedValue($root, $subKey, $name) {",
        "    $k = $root.OpenSubKey($subKey, $false)",
        "    if ($null -eq $k) { return $null }",
        "    try { return $k.GetValue($name, $null) } finally { $k.Dispose() }",
        "}",
        "function Set-DefaultValue($root, $subKey, $value) {",
        "    $k = $root.CreateSubKey($subKey)",
        "    try { $k.SetValue('', $value, [Microsoft.Win32.RegistryValueKind]::String) } finally { $k.Dispose() }",
        "}",
        "function Set-NamedValue($root, $subKey, $name, $value) {",
        "    $k = $root.CreateSubKey($subKey)",
        "    try { $k.SetValue($name, $value, [Microsoft.Win32.RegistryValueKind]::String) } finally { $k.Dispose() }",
        "}",
        "try {",
        "    $alreadySynced = (",
        "        (Get-DefaultValue $classes $ext) -eq $progId -and",
        "        (Get-NamedValue $classes ($ext + '\\OpenWithProgids') $progId) -eq '' -and",
        "        (Get-DefaultValue $classes $progId) -eq $desc -and",
        "        (Get-DefaultValue $classes ($progId + '\\DefaultIcon')) -eq $icon -and",
        "        (Get-NamedValue $classes ($progId + '\\shell\\open') 'Icon') -eq $openIcon -and",
        "        (Get-DefaultValue $classes ($progId + '\\shell\\open\\command')) -eq $openCmd",
        "    )",
        "    if ($alreadySynced) { Write-Output 'unchanged'; exit 0 }",
        "    Set-DefaultValue $classes $ext $progId",
        "    Set-NamedValue $classes ($ext + '\\OpenWithProgids') $progId ''",
        "    Set-DefaultValue $classes $progId $desc",
        "    Set-DefaultValue $classes ($progId + '\\DefaultIcon') $icon",
        "    Set-NamedValue $classes ($progId + '\\shell\\open') 'Icon' $openIcon",
        "    Set-DefaultValue $classes ($progId + '\\shell\\open\\command') $openCmd",
        "    Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class KeilShellNotify { [DllImport(\"shell32.dll\")] public static extern void SHChangeNotify(int wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2); }'",
        "    [KeilShellNotify]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero)",
        "    Write-Output 'updated'",
        "} finally {",
        "    $classes.Dispose()",
        "}"
    ].join('\n');
}

export async function syncWindowsLauncherAssociation(options: {
    extensionPath: string;
    globalStoragePath?: string;
    appRoot?: string;
    execPath?: string;
}): Promise<'updated' | 'unchanged' | 'skipped'> {
    if (process.platform !== 'win32' || !options.appRoot) {
        return 'skipped';
    }
    const codeExe = findVSCodeExecutable({
        appRoot: options.appRoot,
        execPath: options.execPath
    });
    if (!codeExe) {
        return 'skipped';
    }
    const sourceIcon = path.join(options.extensionPath, 'res', 'icons', 'keil-launcher.ico');
    const iconPath = ensureStableLauncherIcon(sourceIcon, options.globalStoragePath);
    if (!iconPath) {
        return 'skipped';
    }
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return new Promise((resolve, reject) => {
        execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', buildWindowsAssociationScript()], {
            windowsHide: true,
            timeout: 7000,
            env: {
                ...process.env,
                KEIL_LAUNCHER_EXT: KEIL_LAUNCHER_EXTENSION,
                KEIL_LAUNCHER_PROGID: KEIL_LAUNCHER_PROGID,
                KEIL_LAUNCHER_DESC: KEIL_LAUNCHER_DESCRIPTION,
                KEIL_LAUNCHER_ICON: iconPath,
                KEIL_LAUNCHER_CODE_EXE: codeExe
            }
        }, (error, stdout) => {
            if (error) {
                reject(error);
                return;
            }
            resolve(stdout.trim() === 'updated' ? 'updated' : 'unchanged');
        });
    });
}
