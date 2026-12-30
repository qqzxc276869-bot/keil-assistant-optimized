# Keil Assistant (优化版)

This repository is maintained by [Goal / qqzxc276869-bot](https://github.com/qqzxc276869-bot) and builds on the [original Keil Assistant](https://github.com/github0null/keil-assistant). It improves nested-project discovery, VS Code builds, and project-file management. The original was developed by cl under the [MIT License](./LICENSE); this repository retains its copyright and license notice. This optimized build is separate from the original author's VS Code Marketplace release.

## New in 1.7.37

Added VS Code Copilot Language Model Tools integration (on VS Code `1.95+` with GitHub Copilot):

- `#keilProjectInfo` (`keil_get_project_info`): Inspect loaded Keil projects, targets, device/toolchain, include paths, defines, source groups/files, and probe status.
- `#keilBuild` (`keil_build`): Build or rebuild a Keil target and return structured compiler diagnostics and build log output.
- `#keilDownload` (`keil_download`): Flash firmware to the connected device (optionally building first), prompting for confirmation before flashing.
- `#keilBuildLog` (`keil_get_build_log`): Read the latest `uv4.log` and parsed diagnostics without starting a build.
- `#keilSelectTarget` (`keil_select_target`): Switch the active project, target, or download driver.

## New in 1.7.36

Opening a Keil project automatically creates a sibling `.keilvscode` launcher file next to `.uvproj` / `.uvprojx` (or generate it manually via **生成 VS Code 工程入口文件** in the project context menu or Command Palette) and registers its Windows file association and icon. Double-clicking the `.keilvscode` file opens the full project workspace directly in VS Code without dragging folders, while keeping `.uvprojx` associated with Keil uVision.

## New in 1.7.35

On Windows, Keil MDK `.uvprojx` projects can automatically use a connected ST-Link, J-Link or CMSIS-DAP probe. Click the plug icon to pin a driver per target or return to automatic detection. The picker screenshot below shows version 1.7.33.

## Changes from the original

The original workflow required creating groups and adding files in Keil, then saving the project so the extension could refresh. This version adds:

| Area | Improvements |
| --- | --- |
| Project discovery | Recursively find nested `.uvproj` / `.uvprojx` files, choose among projects by path, remember manually opened projects, keep the outer source workspace open, and create sibling `.keilvscode` launcher files so projects open in VS Code on double-click. |
| Builds | Show the active project and target in the status bar with build, rebuild, build-then-download, and rebuild-then-download actions. Save files before building, require a successful build before flashing, and prevent overlapping tasks. |
| Project management | Create or remove Keil groups, add several existing files to a chosen target and group at once, automatically add newly created or Explorer-copied `.c` files by directory, remove project references without deleting disk files, and add sibling header directories to the chosen target's IncludePath. |
| Editor configuration | Place C/C++ IntelliSense settings in the workspace containing the project while preserving JSONC comments and user configurations. |

Builds and downloads still use the locally installed Keil tools. Groups and file references can be managed in VS Code.

## Screenshots of the new features

### Create a Keil group

Right-click the project or target in the Keil project tree and choose **Create Keil Group**.

![The Template project context menu shows the command to create a Keil group](https://raw.githubusercontent.com/qqzxc276869-bot/keil-assistant-optimized/v1.7.33/res/preview/optimized/create-keil-group.png)

### Add multiple files or delete a group

Right-click a group to add several files at once or delete the group while keeping its files on disk.

![The CMSIS group menu shows commands for adding files and deleting the group](https://raw.githubusercontent.com/qqzxc276869-bot/keil-assistant-optimized/v1.7.33/res/preview/optimized/manage-keil-group.png)

### Build and download from the status bar

The status bar shows the current project and target, the Build and Download and Rebuild and Download buttons, and the USB detection status.

![The status bar shows the active target, build and download buttons, and ST-Link USB status](https://raw.githubusercontent.com/qqzxc276869-bot/keil-assistant-optimized/v1.7.33/res/preview/optimized/keil-status-bar.png)

### Select a Keil download tool

On Windows the extension detects ST-Link, J-Link, CMSIS-DAP and other supported USB probes when opening a target, about every two seconds, and before each download. Connecting a probe updates the active target’s Keil settings without starting a flash operation. Click the plug icon to pin a driver for this target or restore automatic detection. The extension keeps the project configuration if no compatible probe is found.

![The Template target's download tool picker lists the installed drivers and marks ST-Link as current](https://raw.githubusercontent.com/qqzxc276869-bot/keil-assistant-optimized/v1.7.33/res/preview/optimized/select-keil-download-tool.png)

## Install locally

Install Node.js and Python. In the repository directory, run `npm ci` and `npm test`, then run `python scripts/package_vsix.py`. The script checks and builds the extension, then creates one local installer named `keil-assistant-<version>.vsix` in the repository directory. It does not create a separate Marketplace package. Packaging a new version does not delete installers for older versions.

In VS Code 1.42 or newer, run **Extensions: Install from VSIX...** and select that file. This build's extension ID is `qqzxc276869-bot.keil-assistant-optimized-276869`. If the original `cl.keil-assistant` is installed, disable it first to avoid two extensions handling the same shortcuts and project view.

## [简体中文](./README.md)

## Overview

Keil Assistant displays Keil C51/ARM projects in VS Code and uses Keil uVision to build, rebuild, and download them. Use it with Microsoft's C/C++ extension. It supports Windows and Keil uVision 5 or later.

![preview](./res/preview/preview.png)

## Getting started

1. Install the C/C++ extension for VS Code. Set `KeilAssistant.MDK.Uv4Path` (ARM) or `KeilAssistant.C51.Uv4Path` (C51) to the absolute path of the corresponding `UV4.exe`.
2. Open the full source folder in VS Code. For example, keep an outer folder containing `Projects` and `Drivers` open instead of opening only the directory that contains a deeply nested `.uvprojx`.
3. The extension discovers `.uvproj` and `.uvprojx` files recursively in the workspace. If it finds several candidates, choose the project by its displayed relative path. Run **查找工作区中的 Keil 工程** from the Command Palette to scan again.
4. You can also use the open icon in the project view or run **打开 Keil 工程** to select a project file manually. Opening a project keeps the current workspace; your selection is remembered when the workspace is reopened.

![load](./res/preview/load.png)

## Common operations

- **Quick actions**: Click the status bar project and target label to switch among loaded Keil projects and targets. The status bar has build, rebuild, build then download, and rebuild then download actions. Both download sequences also appear in the Keil project view toolbar and on target rows. With no project loaded, the label opens one.

- **Build, rebuild, download**: The existing project-view buttons remain available. `F7` builds the active target, `Ctrl+Alt+F7` rebuilds, and `Ctrl+Alt+D` downloads directly. **编译并下载到设备** and **重新编译并下载到设备** save files and wait for a successful build or full rebuild, including any missing-header-path repair retry, before issuing Keil's `-f` download command. A failed or cancelled build stops the download. During builds, the bottom status bar shows a percentage that gradually rises to at most 95%; only a successful build shows 100%, while a failed build keeps its last value. The build percentage is estimated from elapsed time, not the proportion of files compiled. All three download paths show a bar and stage percentage in the bottom status bar: 0% at start, 33% when erase completes, 67% when programming completes, and 100% when verification completes. These are **completed download stages**, not a percentage of bytes written. A failed download does not advance to 100%. Fast completion or failure remains visible briefly, with a five-second status bar result. Check Keil's raw output for flashing results; the extension cannot independently confirm that the board is running correctly.

  ![build](./res/preview/build.png)

- **Repair missing header search paths automatically**: When a build run by the extension reports a missing `.h`, `.hpp`, or `.inc` file, the extension searches the project's source tree. A unique match owned by the current project adds its directory to that target's Keil `IncludePath` and retries the build. Duplicate names require your selection. A match found only in the wider workspace also requires confirmation. Missing files are reported so they can be copied into the project. Automatic retries are limited to three.

- **Rename or move project files in VS Code Explorer.** The extension updates the references in each open Keil project and preserves the original group and per-file compiler options. Automatic imports respect neighboring project directories. Using a header owned by another project requires an explicit selection.

- **Automatically add new files**: Create a `.c` file in the VS Code Explorer and save it for the first time, or drag `.c` files into an open workspace folder from Windows File Explorer. The extension uses the file's directory to find the loaded Keil project, target, and group. Headers stay on disk without being added to groups; if a sibling header exists, its directory is added to Keil's IncludePath. An existing group associated with a parent folder takes priority: a `SYSTEM` group containing files from `SYSTEM/delay` also receives new `.c` files from `SYSTEM/lcd`. Only when no parent group applies does the extension use a matching leaf group or create one for an unambiguous target. Ambiguous projects or targets require a choice, which is remembered for the directory. To change it, run **清除自动添加的文件夹分组记录** from the Command Palette. Set `KeilAssistant.Project.AutoAddNewFiles` to `false` to turn automatic addition off.

- **Import files already copied**: Right-click a folder in the VS Code Explorer and choose **扫描文件夹并补入 Keil 工程**, or run that command from the Command Palette and select a folder. The extension scans only `.c` files, matches or creates groups by folder, and skips existing references. Use this for files copied before the new watcher was installed.

- **Manually add existing files**: Select one or several files in the VS Code Explorer and choose **将文件添加到 Keil 工程**. You can also run the command from the Command Palette and select several files in the file picker. Choose the loaded Keil project, target, and group; the extension updates the project file in one operation. Supported types include `.c`, `.cpp`, `.s` / `.S`, `.asm`, `.a51`, `.h`, `.hpp`, `.inc`, and `.lib`. Adding a C/C++ header also adds its directory to the chosen target's Keil `IncludePath`, without duplicating an existing path. Files already in the project are reported with their existing group.

- **Manage the Keil project tree directly**: Right-click a project or target in the extension's project tree and choose **新建 Keil 分组**. Right-click a group to choose **将文件添加到 Keil 分组** or **删除 Keil 分组（保留磁盘文件）**. Removing a nonempty group asks for confirmation, removes its project references, and keeps disk files. Right-click a file in a group and choose **从 Keil 工程移除文件引用** to remove only that reference. These commands also work from the Command Palette. **Delete** in VS Code's built-in Explorer deletes disk files.

- **Keep µVision open while adding files in VS Code.** Save any pending project settings in µVision first. After an addition, switch back to µVision and choose **Yes** at the **Project File … has been modified externally, Reload ?** prompt. For automatic refresh, enable **Automatic reload of externally modified files** under **Edit → Configuration → Editor → File and Project Handling**. This option also reloads externally modified source files. [Keil editor settings](https://www.keil.com/support/man/docs/uv4cl/uv4cl_dg_editsettings.htm)

- **Refresh after changing the project in Keil**: After adding or removing source files or editing include paths in Keil, click **Save All** there. The project view refreshes when the extension detects the project file change.

  ![keil_save_all](./res/preview/keil_save_all.png)

- **Open a source file**: Single click opens a preview; double click keeps the editor tab open.

  ![open_file](./res/preview/open_file.png)

- **Switch targets**: Use the switch button on a project to select a Keil target. Microsoft C/C++ follows the selected target automatically.

  ![active_target](./res/preview/active_target.png)

- **Inspect references**: After building an ARM project, expand a source item to see its references.

  ![show_referance](./res/preview/ref_show.png)

## VS Code diagnostics and Keil builds

Starting with 1.7.38, loading, reloading or switching the active project or target selects its IntelliSense configuration by default. In a multi-root workspace, open a C/C++ file in the matching workspace folder to apply the selection. To select configurations manually, turn off `KeilAssistant.Project.AutoSelectCppConfiguration` and run `C/C++: Select a Configuration...`.

The extension generates `.vscode/c_cpp_properties.json` in the workspace containing the project so the editor can read its include paths and defines. Updates preserve JSONC comments, other configurations, and existing formatting. Red squiggles come from IntelliSense and do not by themselves mean the Keil build failed. Check the Keil build output first; if it succeeds, inspect the selected C/C++ configuration, device defines, and include paths.

## Other settings

- `KeilAssistant.Project.AutoAddNewFiles`: Enabled by default. When a supported file is created in VS Code and saved for the first time, add it to the Keil project using its directory. Turn this off to use only the manual add commands.
- `KeilAssistant.Project.AutoCreateLauncher`: Enabled by default. Automatically creates a sibling `.keilvscode` launcher file next to `.uvproj` / `.uvprojx` when opening a Keil project so double-clicking it opens the full workspace in VS Code. Disable it to generate launchers manually only.
- `KeilAssistant.Project.ExcludeList`: Excludes projects from discovery by filename or workspace-relative path. The default is an empty list, `[]`.
- `KeilAssistant.Project.FileLocationList`: Optional project paths for projects outside the workspace or in locations that discovery skips. Relative paths in folder settings start at that folder. Relative paths in workspace settings start at the first workspace folder.

## Feedback and contact

- [Report an issue or suggest an improvement](https://github.com/qqzxc276869-bot/keil-assistant-optimized/issues)
- Maintainer email [qqzxc276869@gmail.com](mailto:qqzxc276869@gmail.com)

## Original project

- [Original Keil Assistant (archived)](https://github.com/github0null/keil-assistant)
