# 九州风神 LM-Series 水冷屏 + R9700 功耗 排查报告

> 2026-11-27 18:xx ｜ 机器：<本机名> ｜ DeepCool 控制台 1.2.14 ｜ 水冷：LM-Series（SN <已隐去>）

## 0. 结论先说（含对先前判断的修正）

| 问题 | 结论 | 依据 |
| --- | --- | --- |
| 水冷屏不亮 | **不是"虚拟显示器丢了"**（先前判断有误）。app 已通过 **WinUSB 成功连上屏幕**，通信正常；问题在**屏幕端推帧/固件/供电** | app 日志：`winusb device[LM-Series] ok! :<已隐去>`（18:09:31、18:38:53 各一次）；设备 `Status=OK / Problem=0 / Present=True / LastArrivalDate=11-27 11:26:51` |
| `query monitors list size is 0` | **是常态，不是故障**：从 10-19 到今天，每天日志都是 0（共 24 天）。说明 LM-Series **不走虚拟显示器通道** | `display-service/logs-server/app_2026-10-19…11-27.log` 全部值为 0 |
| 读不到 R9700 功耗 | **DeepCool 长期 bug，与今天无关**：内置 **HWiNFO Engine SDK 8.22**，GPU 型号从 10-18 起就只识别成 `"AMD"` / `"AMD Radeon"`（认得 32GB 显存但认不出型号/功耗） | worker 日志 30+ 天 `"name": "AMD"`；`HWiNFO64.dll = 8.22.0.0`（x86 目录里反而是 8.29） |
| 卡/驱动/系统本身 | **完全正常**：HWiNFO **8.60** 能读全 R9700 —— GPU 33°C、显存 34°C、热点 34°C、**TBP 35.483W**、最大功率 **54.139W**、风扇 1703RPM、电压/电流/频率全有 | 用户 HWiNFO 8.60 截图 |

---

## 1. 水冷屏：按顺序做这三步（从软到硬）

### 第 1 步：让 app 重新推一次画面（软，最先试）

在 DeepCool 控制台 →「设备 / LM-Series」页：

1. 「个性化设置」下拉：**从「数字模式」切到别的模式，再切回「数字模式」**（触发重新推帧）；
2. 把「亮度控制」滑杆**拉到 100% 再拉回原值**；
3. 点页面上的「应用 / 保存」（若有）；
4. 顺手确认「禅状态」开关是关的（截图里是关的，正常）。

> 理由是：app 与屏的 WinUSB 通道是通的（日志 `ok!`），但"通道通"≠"正在推画面"。
> 切换模式/亮度会强制重发一帧配置。

### 第 2 步：断电重插水泵的 USB（标准的屏幕固件卡死解法）

屏幕供电和通信都走水冷泵那根 **USB 线（接主板内置 USB 2.0 针脚）**。屏幕固件在蓝屏硬重启后可能卡在"已知设备但不出画面"的状态：

1. **完全关机**（不是重启，要断电源/关电源开关，等一下让主板放电）；
2. 拔下 **水泵的 USB 线**（主板上的 9-pin USB 2.0 内部接口），等 5 秒再插回（换一个 USB 2.0 针脚更好）；
3. 开机 → 打开 DeepCool 控制台 → 看屏幕是否点亮。

> 注意：**别在开机状态下拔插**（USB 热插拔这类复合设备容易让固件再次卡住）。

### 第 3 步：重装 DeepCool 软件

1. 控制面板卸载 DeepCool（**卸载时不要勾"删除配置"**，避免把风扇曲线/屏幕主题一起清掉；若已清掉，重装后重新设一遍）；
2. 装官网最新版（当前是 1.2.14，新版可能同时修 SDK 8.22 → 8.29+ 的问题）；
3. 装完打开 → 设备页认到 LM-Series → 应用一次主题。

---

## 2. R9700 功耗显示：三条路（按推荐度）

| 方案 | 做法 | 优点 / 风险 |
| --- | --- | --- |
| **A. 升级 DeepCool** | 官网下最新版覆盖安装 | 最干净；若新版把 SDK 升到 8.29+ 就直接解决（当前 8.22） |
| **B. HWiNFO 共享内存**（低成本试） | 打开 HWiNFO 8.60 → **Settings/设置 → 勾选 `Shared Memory Support`（共享内存支持）** → 让 HWiNFO 常驻后台 → 管理员跑 `fix-deepcool.ps1`（只跑 B 段重启 Sensor Bridge） | 不用改任何文件；但 8.22 的 SDK 客户端读 8.60 的共享内存 ABI 可能不兼容，**属于试验** |
| **C. 绕开 DeepCool** | 用 HWiNFO 自己的 OSD / 桌面小工具显示功耗与水冷屏并列 | 一定能看到数据；缺点是不在水冷屏上 |

> 说明：我尝试过用官方 HWiNFO 8.60 安装包替换 DeepCool 的 `HWiNFO64.dll`，但**官方安装包里不含 SDK 版 `HWiNFO64.dll`**（Engine SDK 是 HWiNFO 单独授权的），所以这条路走不通，只能 A 或 B。

---

## 3. 已交付脚本（都在 `scripts/system/`）

| 脚本 | 权限 | 作用 | 备注 |
| --- | --- | --- | --- |
| `fix-deepcool.ps1` | **管理员** | 重启 JZFS 两个服务 + 打印 SDK 版本与共享内存状态；`-RestartApp` 顺带重启控制台 | 日志 `%USERPROFILE%\deepcool-fix-*.log`。⚠️ 其中"重启 display service / pnputil 重启虚拟显示设备"**只在系统显示器列表里出现过水冷屏时才有意义**（本机历史上从没出现过，属常态化 0） |
| `verify-deepcool-after-reboot.ps1` | 普通 | 只读验收：显示器列表 / display 日志 / SDK 版本 / 找 HWiNFO INI | 随时可跑，输出 `%USERPROFILE%\deepcool-verify-*.log` |

---

## 4. 已排除的项（别再往这些方向查）

- ❌ 虚拟显示驱动没装/坏了 → `JZFSDisplayDriver Device` `OK`，`oem21.inf` 在位，`WUDFRd` RUNNING，驱动版本 16.52.55.31。
- ❌ USB 设备掉线 → LM-Series `LastArrivalDate=11-27 11:26:51`（开机时枚举），此后 `LastRemovalDate` 为空，全程未掉。
- ❌ 显卡/驱动问题 → HWiNFO 8.60 全项可读。
- ❌ 页面文件/USB 盘影响 → 页面文件只在 `C:\pagefile.sys`。
- ⚠️ 显示器配置损坏 → `GraphicsDrivers\Configuration` 无 JZFS 条目，是因为它本来就**不注册为显示器**（与 24 天日志一致），不是损坏。

---

## 5. 顺带修好的（同一轮）

- 系统卡死/蓝屏根因（外接 USB 盘反复掉线 → `disk 51` + `NTFS 98` 一天 8 次 + 蓝屏 0x1E）已由用户拔盘解决，40 分钟事件归零 → 见 `freeze-diagnosis-2026-11-27.md`。
- 开机自启已精简（用户级已完成，管理员级待跑 `disable-autostart.ps1`）。
- DSH host 崩溃（`dsh-experimental-inspector` 的未捕获异常）已通过移除该实验包处理。
