# 开机卡顿 / 蓝屏（0x1E）与开机自启排查报告

> 日期：2026-11-27 18:0x ｜ 机器：<本机名>（Win11 专业工作站 26300，30.8GB RAM，R9700）
> 症状：开机后卡顿；今天多次「突然卡死」；11:26 蓝屏后自动重启（此前 10:47 意外关机）；期间注销重新登录过。

---

## 1. 结论（按重要度）

| # | 发现 | 判定 | 状态 |
| --- | --- | --- | --- |
| 1 | **外接 USB 盘反复掉线**：`disk` 51「传呼期间在设备 `\Device\Harddisk3\DRxx` 上检测到一个错误」+ `Ntfs` 98「卷 D: 需要脱机修复」一天 **8 次**（00:01–08:27），每次卷号都变（61→82） | **卡死/蓝屏主因**：掉线瞬间做了内存映射 I/O（分页/驱动读写）就会卡住整机 | ✅ 用户已于 18:0x 拔掉全部 U 盘；**之后 40 分钟事件归零** |
| 2 | **蓝屏 0x0000001E**（KMODE_EXCEPTION_NOT_HANDLED，参数 `c0000005 / fffff800b6a31175 / 0 / 40246`），dump `C:\Windows\Minidump\112726-12593-01.dmp`（4.7MB，11-27 11:26:52）；**11-17 16:38 也有一次**（`111726-20906-01.dmp`） | 与 #1 的 I/O 失败相符；但也可能是驱动（需 dump 分析确认） | ⏳ 待分析 dump |
| 3 | **开机自启过多**：HKCU Run 8 项、启动文件夹 2 项、登录触发计划任务 4 项、Auto 第三方服务 20+ | 加重开机负担与内存占用（WallpaperEngine 尤其吃 GPU/CPU） | ✅ 用户级已清理；管理员级待执行脚本 |
| 4 | 硬件健康：2 块 NVMe（YMTC 954G / Great Wall 932G）`Healthy`；C:/G: NTFS `Healthy`；页面文件只在 `C:\pagefile.sys`（固定 64GB） | 排除「页面文件在 USB 盘」这一嫌疑 | ✅ 无需处理 |

> 关键：拔掉 U 盘后 `disk 51 / NTFS 98` 不再产生（18:0x–18:4x 无记录），说明 **#1 已被移除**。如果之后仍卡死，再查 #2 的驱动与 VBS。

---

## 2. 证据

### 2.1 蓝屏与意外关机

```
2026/11/27 11:26:55  1001  WER-SystemErrorReporting
  计算机已经从检测错误后重新启动。检测错误: 0x0000001e
  (0xffffffffc0000005, 0xfffff800b6a31175, 0x0000000000000000, 0x0000000000040246)
  dump: C:\Windows\Minidump\112726-12593-01.dmp
2026/11/27 11:26:56  6008  EventLog   上一次系统的 10:47:49 关闭是意外的
2026/11/27 11:26:46  41    Kernel-Power  系统已在未先正常关机的情况下重新启动
2026/11/17 16:38:54  dump: 111726-20906-01.dmp（同类蓝屏，11-17 也有）
```

### 2.2 USB 盘反复掉线（今天 8 次，间隔约 40–50 分钟）

```
2026/11/27 08:27:24  98  Ntfs  卷 D: (\Device\HarddiskVolume82) 需要脱机一段时间以执行错误修复
2026/11/27 08:27:22  51  disk  传呼期间在设备 \Device\Harddisk3\DR52 上检测到一个错误
2026/11/27 06:35:11  98  Ntfs  卷 D: (\Device\HarddiskVolume79) ...
2026/11/27 06:35:09  51  disk  ... \Device\Harddisk3\DR50 ...
2026/11/27 06:00:33  98  Ntfs  卷 D: (\Device\HarddiskVolume76) ...
2026/11/27 04:47:27  98  Ntfs  卷 D: (\Device\HarddiskVolume73) ...
2026/11/27 02:32:10  98  Ntfs  卷 D: (\Device\HarddiskVolume70) ...
2026/11/27 01:41:40  98  Ntfs  卷 D: (\Device\HarddiskVolume67) ...
2026/11/27 00:50:28  98  Ntfs  卷 D: (\Device\HarddiskVolume64) ...
2026/11/27 00:01:40  98  Ntfs  卷 D: (\Device\HarddiskVolume61) ...
```

- 卷号每次都是**新的**（61→82 单调递增）= 设备被反复「识别 → 挂载 → 掉线」。
- `\Device\Harddisk3` = 第 4 块物理盘；当前系统只有 Harddisk0/1（两块 NVMe），故它必然是那块 USB 盘。
- 当时还存在 `F: UsbDisk 238GB exFAT`（Lite BLACKVISION，USB 接口）；拔掉后磁盘列表只剩 2 块 NVMe。

### 2.3 拔盘后验证

```
18:0x–18:4x  System 日志：无 disk 51 / Ntfs 98 / 153 / 129 / 157 记录
Get-PhysicalDisk：仅 0=YMTC PC411-1TB、1=Great Wall GW3000（均 Healthy）
Get-Volume：仅 C:（系统 NTFS 954G）、G:（GW3000 NTFS 932G）
```

---

## 3. 已完成的清理（用户级，可回滚）

备份目录：`docs/reports/startup-backup-2026-11-27/`（`HKCU-Run.reg`、`HKLM-Run.reg`、各计划任务 XML、被移出的启动文件）

### 3.1 HKCU `...\CurrentVersion\Run` 移除 5 项

| 项 | 原命令 | 原因 |
| --- | --- | --- |
| OneDrive | `OneDrive.exe /background` | 不需要开机同步 |
| Microsoft.Lists | `OneDrive.Sync.Service.exe` | OneDrive 组件 |
| SakuraCat | `com.sakuracat.app.exe --autostart` | 未知第三方常驻 |
| WallpaperEngine | `wallpaper64.exe -silent` | 动态壁纸，吃 GPU/CPU，卡顿嫌疑大 |
| MicrosoftEdgeAutoLaunch_… | `msedge.exe --win-session-start` | Edge 预启动，纯内存占用 |

### 3.2 启动文件夹移出 2 项（文件已移到备份目录，未删除）

| 文件 | 影响 |
| --- | --- |
| `dsh-translate-shim.cmd` | ⚠️ DSH「思考过程翻译」会失效（它提供 `127.0.0.1:8765`）。需要时把文件移回 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\`，或直接双击运行 |
| `Ollama.lnk` | ⚠️ Ollama 不再开机常驻；要用本地 Ollama 时手动启动 |

### 3.3 用户/登录触发计划任务禁用 2 项

- `OneDrive Startup Task-S-1-5-21-…-1001` → Disabled
- `QwenUbuntu-Keepalive` → Disabled（WSL 不再登录即拉起，省内存；用 Qwen vLLM 时手动 `modelctl start`）

### 3.4 明确保留（符合「只留远程 + 硬件驱动/系统」）

| 类别 | 保留项 |
| --- | --- |
| 远程控制 | `GameViewer`（Run）、`GameViewerService`、`Parsec`（pservice） |
| 硬件控制（散热/灯效/传感器） | `DeepCool`（Run）、`JZFS Display Service`、`JZFS Sensor Bridge Service`（DeepCool 的服务）、`FanControl`、`MSI_Center_Service`、`MSI_Case_Service`、`Mystic_Light_Service`、`LightKeeperService` |
| 驱动/系统 | `AMDNoiseSuppression`（AMD 驱动组件）、`RtkAudUService`（Realtek 音频）、`MDCoreSvc`（Defender）、`WSLService`、所有 `C:\Windows\` 下服务 |

---

## 4. 待执行：管理员级清理（一条命令）

需要管理员权限（当前会话是普通用户），脚本已就绪并试跑通过（能正确识别权限、中文正常）：

```powershell
# 右键「终端(管理员)」/ PowerShell 以管理员身份运行：
powershell -ExecutionPolicy Bypass -File "G:\GPT_prj\ai\scripts\system\disable-autostart.ps1" -WhatIf   # 先预览
powershell -ExecutionPolicy Bypass -File "G:\GPT_prj\ai\scripts\system\disable-autostart.ps1"           # 执行
```

它会做两件事：

1. **禁用 AMD 计划任务**：`StartCN`、`StartCNBM`、`StartDVR`（AMD Software 后台通知/录制；显卡驱动本体不受影响）——目前 3 个都是 `Ready`。
2. **调整非必要自动服务**：

| 服务 | 改成 | 原因 |
| --- | --- | --- |
| `com.sakuracat.app-core-service` | Disabled | 未知应用常驻 |
| `MvLogServer` | Disabled | MVS 机器视觉日志（无工业相机时无用） |
| `CodexSandboxService.OpenAI.Codex` | Manual | Codex 沙箱，用时再起 |
| `OfficePLUS Service`、`ClickToRunSvc` | Manual | Office 按需拉起 |
| `edgeupdate`、`GoogleUpdater*`×2、`QianwenUpdater*`×2 | Manual | 各类更新器 |

脚本会把每步写进 `%USERPROFILE%\dsh-autostart-<时间>.log`，便于逐条回滚。

---

## 5. 如果之后仍然卡死

按顺序做：

1. **分析蓝屏 dump**（需要 WinDbg 或 BlueScreenView）：`C:\Windows\Minidump\112726-12593-01.dmp`。重点关注 `0xfffff800b6a31175` 落在哪个驱动模块（`!analyze -v`）。11-17 的 dump 可作对照。
2. **VBS/Hyper-V 与 GPU 驱动**：本机 `VBS Enabled + Hypervisor present`（`Hyper-V-Hypervisor 129` / `Kernel-Boot 153`），AMD ROCm 与虚拟化栈偶有冲突；若 dump 指向 `amdkmdag`/`dxgkrnl`，可考虑关闭内存完整性（Core Isolation）或 VBS 后再测。
3. **内存诊断**：`mdsched.exe`（重启后跑一次），排除内存条不稳定（0x1E 也可能是内存/驱动越界）。
4. **那块 USB 盘若还要用**：换线 + 换后置 USB 口 + `chkdsk F: /f`（exFAT）或 `Repair-Volume -DriveLetter F -Scan`；反复掉线多为供电/线材/主控问题。
5. **对 C:/G: 只读体检**（不影响使用）：`Repair-Volume -DriveLetter C -Scan`、`Repair-Volume -DriveLetter G -Scan`。

---

## 6. 回滚清单

| 操作 | 回滚 |
| --- | --- |
| HKCU Run 5 项 | 双击 `docs/reports/startup-backup-2026-11-27/HKCU-Run.reg`（会恢复全部 5 项） |
| 启动文件夹 2 项 | 把 `dsh-translate-shim.cmd`、`Ollama.lnk` 移回 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\` |
| 计划任务 2 项 | `Enable-ScheduledTask -TaskName 'OneDrive Startup Task-…'` / `'QwenUbuntu-Keepalive'` |
| 管理员脚本改动 | 按 `%USERPROFILE%\dsh-autostart-*.log` 里的 `原 StartMode → 新值` 改回；任务用 `Enable-ScheduledTask -TaskName StartCN` |
