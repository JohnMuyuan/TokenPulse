/*
 * 桌宠键鼠互动、全屏置顶保活与密码框自动捂眼监听（Windows 独立后台轻量进程）。
 *
 * 设计要点：
 * 1. 绝不在 Electron 主进程 UI 线程安装全局钩子（避免主进程繁忙时拖卡整台电脑鼠标）。
 * 2. 独立子进程以 AboveNormal 优先级运行，优先通过隐藏消息窗口注册 Windows Raw Input（RIDEV_INPUTSINK）
 *    接收硬件级键盘、鼠标按键与相对位移（WM_INPUT）——无需 WH_KEYBOARD_LL/WH_MOUSE_LL 钩子，
 *    不阻滞系统输入、不被全屏游戏调用 GetAsyncKeyState 吃掉按键锁存位、且在 FPS/3D 游戏锁死光标时仍可读相对移动；
 *    同时保留 GetAsyncKeyState 轻量化对齐兜底防卡键与兼容受限环境。
 * 3. 通过异步零注入的 SetWinEventHook（EVENT_SYSTEM_FOREGROUND / SWITCHEND）与 Z-order 遮挡检测，
 *    在全屏/无边框游戏覆盖桌宠时立即以 SetWindowPos(HWND_TOPMOST, SWP_NOACTIVATE) 无焦点拉回最顶层。
 * 4. 隐私优先：检测到焦点在密码框（IsPassword=true）时，子进程内立即停止输出任何按键（但仍排空 GetAsyncKeyState 的锁存位，
 *    确保切出密码框后绝不会补发密码期间的按键）；按键仅在内存中瞬间触发动画，绝不记录、不落盘、不上传。
 * 5. 前台是管理员权限的窗口（原神等）时，Windows 不把输入交给普通权限进程。用户打开开关后，只把这个监听进程提权：
 *    程序装在 Program Files 下（普通权限改不了），经命名管道和主程序通信；拒绝授权或中途断开就退回普通监听。
 * 6. 零残留：子进程监听 stdin 关闭与父进程 PID 存活，主进程停止/退出或关闭桌宠时立刻 PostQuitMessage 退出。
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { dataDir } from "../core/paths";

/** 定位系统自带的 Windows PowerShell 绝对路径（不依赖用户 PATH 配置，找不到再回退 powershell.exe）。 */
function resolvePowerShellExe(): string {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR;
  if (sysRoot) {
    const candidate = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch { /* ignore */ }
  }
  return "powershell.exe";
}

/** 定位系统内置 .NET Framework 4.x 编译器 csc.exe（编译一次缓存成轻量原生辅助程序，内存从 ~170 MB 降至 ~5 MB）。 */
function resolveCscExe(): string | null {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR;
  if (!sysRoot) return null;
  for (const arch of ["Framework64", "Framework"]) {
    const candidate = path.join(sysRoot, "Microsoft.NET", arch, "v4.0.30319", "csc.exe");
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch { /* ignore */ }
  }
  return null;
}

export type KeyLayout = {
  /** 飘字展示的短符号（1~3 字符）。 */
  key: string;
  /** 极简像素键盘上的行（0=数字/上排, 1=中排, 2=下排, 3=空格/底排）。 */
  row: number;
  /** 极简像素键盘上的列（0..8，从左到右）。 */
  col: number;
  /** 左手区还是右手区（决定拍左爪还是右爪）。 */
  hand: "left" | "right";
};

export type DeskPetInputEvent =
  | { type: "key"; key: string; row: number; col: number; hand: "left" | "right"; hold?: boolean }
  | { type: "keyup"; key: string; row: number; col: number; hand: "left" | "right" }
  | { type: "mouse"; left: boolean; right: boolean }
  | { type: "mousedelta"; dx: number; dy: number }
  | { type: "password"; active: boolean };

/** Windows 虚拟键码（VK）→ 极简像素键盘键位与展示字形。 */
const VK_LAYOUT: Record<number, KeyLayout> = {
  // 顶排数字 & 功能键（row 0）
  0x1b: { key: "Esc", row: 0, col: 0, hand: "left" },
  0xc0: { key: "`", row: 0, col: 0, hand: "left" },
  0x31: { key: "1", row: 0, col: 0, hand: "left" },
  0x32: { key: "2", row: 0, col: 1, hand: "left" },
  0x33: { key: "3", row: 0, col: 2, hand: "left" },
  0x34: { key: "4", row: 0, col: 3, hand: "left" },
  0x35: { key: "5", row: 0, col: 4, hand: "left" },
  0x36: { key: "6", row: 0, col: 5, hand: "right" },
  0x37: { key: "7", row: 0, col: 6, hand: "right" },
  0x38: { key: "8", row: 0, col: 7, hand: "right" },
  0x39: { key: "9", row: 0, col: 7, hand: "right" },
  0x30: { key: "0", row: 0, col: 8, hand: "right" },
  0xbd: { key: "-", row: 0, col: 8, hand: "right" },
  0xbb: { key: "=", row: 0, col: 8, hand: "right" },
  0x08: { key: "⌫", row: 0, col: 8, hand: "right" },
  // 小键盘数字与运算符也归入对应键位
  0x60: { key: "0", row: 0, col: 8, hand: "right" },
  0x61: { key: "1", row: 0, col: 0, hand: "right" },
  0x62: { key: "2", row: 0, col: 1, hand: "right" },
  0x63: { key: "3", row: 0, col: 2, hand: "right" },
  0x64: { key: "4", row: 0, col: 3, hand: "right" },
  0x65: { key: "5", row: 0, col: 4, hand: "right" },
  0x66: { key: "6", row: 0, col: 5, hand: "right" },
  0x67: { key: "7", row: 0, col: 6, hand: "right" },
  0x68: { key: "8", row: 0, col: 7, hand: "right" },
  0x69: { key: "9", row: 0, col: 7, hand: "right" },
  0x6a: { key: "*", row: 0, col: 7, hand: "right" },
  0x6b: { key: "+", row: 0, col: 8, hand: "right" },
  0x6d: { key: "-", row: 0, col: 8, hand: "right" },
  0x6e: { key: ".", row: 2, col: 7, hand: "right" },
  0x6f: { key: "/", row: 2, col: 8, hand: "right" },
  // F1~F12 与导航功能键
  0x70: { key: "F1", row: 0, col: 0, hand: "left" },
  0x71: { key: "F2", row: 0, col: 1, hand: "left" },
  0x72: { key: "F3", row: 0, col: 2, hand: "left" },
  0x73: { key: "F4", row: 0, col: 3, hand: "left" },
  0x74: { key: "F5", row: 0, col: 3, hand: "left" },
  0x75: { key: "F6", row: 0, col: 4, hand: "left" },
  0x76: { key: "F7", row: 0, col: 5, hand: "right" },
  0x77: { key: "F8", row: 0, col: 5, hand: "right" },
  0x78: { key: "F9", row: 0, col: 6, hand: "right" },
  0x79: { key: "F10", row: 0, col: 7, hand: "right" },
  0x7a: { key: "F11", row: 0, col: 7, hand: "right" },
  0x7b: { key: "F12", row: 0, col: 8, hand: "right" },
  0x21: { key: "PgUp", row: 0, col: 8, hand: "right" },
  0x22: { key: "PgDn", row: 2, col: 8, hand: "right" },
  0x23: { key: "End", row: 2, col: 8, hand: "right" },
  0x24: { key: "Home", row: 0, col: 8, hand: "right" },
  0x2d: { key: "Ins", row: 0, col: 8, hand: "right" },

  // QWERTY 上排（row 0）
  0x09: { key: "⇥", row: 0, col: 0, hand: "left" },
  0x51: { key: "Q", row: 0, col: 0, hand: "left" },
  0x57: { key: "W", row: 0, col: 1, hand: "left" },
  0x45: { key: "E", row: 0, col: 2, hand: "left" },
  0x52: { key: "R", row: 0, col: 3, hand: "left" },
  0x54: { key: "T", row: 0, col: 4, hand: "left" },
  0x59: { key: "Y", row: 0, col: 5, hand: "right" },
  0x55: { key: "U", row: 0, col: 6, hand: "right" },
  0x49: { key: "I", row: 0, col: 7, hand: "right" },
  0x4f: { key: "O", row: 0, col: 8, hand: "right" },
  0x50: { key: "P", row: 0, col: 8, hand: "right" },
  0xdb: { key: "[", row: 0, col: 8, hand: "right" },
  0xdd: { key: "]", row: 0, col: 8, hand: "right" },
  0xdc: { key: "\\", row: 0, col: 8, hand: "right" },

  // ASDF 中排（row 1）
  0x41: { key: "A", row: 1, col: 0, hand: "left" },
  0x53: { key: "S", row: 1, col: 1, hand: "left" },
  0x44: { key: "D", row: 1, col: 2, hand: "left" },
  0x46: { key: "F", row: 1, col: 3, hand: "left" },
  0x47: { key: "G", row: 1, col: 4, hand: "left" },
  0x48: { key: "H", row: 1, col: 5, hand: "right" },
  0x4a: { key: "J", row: 1, col: 6, hand: "right" },
  0x4b: { key: "K", row: 1, col: 7, hand: "right" },
  0x4c: { key: "L", row: 1, col: 8, hand: "right" },
  0xba: { key: ";", row: 1, col: 8, hand: "right" },
  0xde: { key: "'", row: 1, col: 8, hand: "right" },
  0x0d: { key: "↵", row: 1, col: 8, hand: "right" },

  // ZXCV 下排（row 2）
  0x5a: { key: "Z", row: 2, col: 0, hand: "left" },
  0x58: { key: "X", row: 2, col: 1, hand: "left" },
  0x43: { key: "C", row: 2, col: 2, hand: "left" },
  0x56: { key: "V", row: 2, col: 3, hand: "left" },
  0x42: { key: "B", row: 2, col: 4, hand: "left" },
  0x4e: { key: "N", row: 2, col: 5, hand: "right" },
  0x4d: { key: "M", row: 2, col: 6, hand: "right" },
  0xbc: { key: ",", row: 2, col: 7, hand: "right" },
  0xbe: { key: ".", row: 2, col: 7, hand: "right" },
  0xbf: { key: "/", row: 2, col: 8, hand: "right" },
  0x2e: { key: "Del", row: 2, col: 8, hand: "right" },

  // 底排：空格、方向键与常用修饰键（Shift / Ctrl / Alt / CapsLock，确保快捷键和中英文切换也即时跟拍）
  0x14: { key: "⇪", row: 1, col: 0, hand: "left" },
  0xa0: { key: "⇧", row: 2, col: 0, hand: "left" },
  0xa1: { key: "⇧", row: 2, col: 8, hand: "right" },
  0xa2: { key: "Ctrl", row: 3, col: 0, hand: "left" },
  0xa3: { key: "Ctrl", row: 3, col: 7, hand: "right" },
  0xa4: { key: "Alt", row: 3, col: 1, hand: "left" },
  0xa5: { key: "Alt", row: 3, col: 7, hand: "right" },
  0x20: { key: "␣", row: 3, col: 4, hand: "left" },
  0x25: { key: "←", row: 3, col: 7, hand: "right" },
  0x26: { key: "↑", row: 3, col: 8, hand: "right" },
  0x28: { key: "↓", row: 3, col: 8, hand: "right" },
  0x27: { key: "→", row: 3, col: 8, hand: "right" },
};

const TRACKED_VKS = Object.keys(VK_LAYOUT).map((n) => Number(n));

export function keyLayoutOf(vk: number): KeyLayout | null {
  return VK_LAYOUT[vk] ?? null;
}

/** 解析后台辅助进程吐出的单行 NDJSON 事件；非法行返回 null。 */
export function parseHelperLine(line: string): DeskPetInputEvent | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed[0] !== "{") return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (obj.t === "k") {
    const vk = Number(obj.vk);
    const layout = keyLayoutOf(vk);
    if (!layout) return null;
    return obj.h === 1 || obj.h === true ? { type: "key", ...layout, hold: true } : { type: "key", ...layout };
  }
  if (obj.t === "ku") {
    const vk = Number(obj.vk);
    const layout = keyLayoutOf(vk);
    if (!layout) return null;
    return { type: "keyup", ...layout };
  }
  if (obj.t === "m") {
    return { type: "mouse", left: obj.l === 1 || obj.l === true, right: obj.r === 1 || obj.r === true };
  }
  if (obj.t === "md") {
    const dx = Number(obj.dx), dy = Number(obj.dy);
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) return null;
    return { type: "mousedelta", dx: Math.round(dx), dy: Math.round(dy) };
  }
  if (obj.t === "pw") {
    return { type: "password", active: obj.v === true || obj.v === 1 };
  }
  return null;
}

/** 生成纯 C#（直接 COM 调用 UIAutomationCore.dll + Win32 Raw Input + 置顶守卫，无 PowerShell/WPF）的轻量后台监听源码。 */
export function buildNativeHelperSource(): string {
  return [
    "using System;",
    "using System.Collections.Generic;",
    "using System.Diagnostics;",
    "using System.IO;",
    "using System.IO.Pipes;",
    "using System.Runtime.InteropServices;",
    "using System.Security.Principal;",
    "using System.Text;",
    "using System.Threading;",
    "",
    "[StructLayout(LayoutKind.Sequential)]",
    "public struct TagRect { public int Left, Top, Right, Bottom; }",
    "",
    "[ComImport, Guid(\"FF48DBA4-60EF-4201-AA87-54103EEF594E\")]",
    "public class CUIAutomationClass {}",
    "",
    "[ComImport, Guid(\"C270F6B5-5C69-4290-9745-7A7F97169468\"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]",
    "public interface IUIAutomationFocusChangedEventHandler {",
    "  [PreserveSig] int HandleFocusChangedEvent([MarshalAs(UnmanagedType.Interface)] IUIAutomationElement sender);",
    "}",
    "",
    "[ComImport, Guid(\"30CBE57D-D9D0-452A-AB13-7AC5AC4825EE\"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]",
    "public interface IUIAutomation {",
    "  void CompareElements(); void CompareRuntimeIds(); void GetRootElement(); void ElementFromHandle(); void ElementFromPoint();",
    "  [PreserveSig] int GetFocusedElement([MarshalAs(UnmanagedType.Interface)] out IUIAutomationElement element);",
    "  void GetRootElementBuildCache(); void ElementFromHandleBuildCache(); void ElementFromPointBuildCache(); void GetFocusedElementBuildCache();",
    "  void CreateTreeWalker(); void get_ControlViewWalker(); void get_ContentViewWalker(); void get_RawViewWalker();",
    "  void get_RawViewCondition(); void get_ControlViewCondition(); void get_ContentViewCondition();",
    "  void CreateCacheRequest(); void CreateTrueCondition(); void CreateFalseCondition();",
    "  void CreatePropertyCondition(); void CreatePropertyConditionEx();",
    "  void CreateAndCondition(); void CreateAndConditionFromArray(); void CreateAndConditionFromNativeArray();",
    "  void CreateOrCondition(); void CreateOrConditionFromArray(); void CreateOrConditionFromNativeArray();",
    "  void CreateNotCondition(); void AddAutomationEventHandler(); void RemoveAutomationEventHandler();",
    "  void AddPropertyChangedEventHandlerNativeArray(); void AddPropertyChangedEventHandler(); void RemovePropertyChangedEventHandler();",
    "  void AddStructureChangedEventHandler(); void RemoveStructureChangedEventHandler();",
    "  [PreserveSig] int AddFocusChangedEventHandler(IntPtr cacheRequest, [MarshalAs(UnmanagedType.Interface)] IUIAutomationFocusChangedEventHandler handler);",
    "  [PreserveSig] int RemoveFocusChangedEventHandler([MarshalAs(UnmanagedType.Interface)] IUIAutomationFocusChangedEventHandler handler);",
    "}",
    "",
    "[ComImport, Guid(\"D22108AA-8AC5-49A5-837B-37BBB3D7591E\"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]",
    "public interface IUIAutomationElement {",
    "  void SetFocus(); void GetRuntimeId(); void FindFirst(); void FindAll(); void FindFirstBuildCache(); void FindAllBuildCache(); void BuildUpdatedCache();",
    "  void GetCurrentPropertyValue(); void GetCurrentPropertyValueEx(); void GetCachedPropertyValue(); void GetCachedPropertyValueEx();",
    "  void GetCurrentPatternAs(); void GetCachedPatternAs(); void GetCurrentPattern(); void GetCachedPattern(); void GetCachedParent(); void GetCachedChildren();",
    "  void get_CurrentProcessId();",
    "  [PreserveSig] int get_CurrentControlType(out int retVal);",
    "  void get_CurrentLocalizedControlType(); void get_CurrentName(); void get_CurrentAcceleratorKey(); void get_CurrentAccessKey();",
    "  void get_CurrentHasKeyboardFocus(); void get_CurrentIsKeyboardFocusable(); void get_CurrentIsEnabled(); void get_CurrentAutomationId();",
    "  void get_CurrentClassName(); void get_CurrentHelpText(); void get_CurrentCulture(); void get_CurrentIsControlElement(); void get_CurrentIsContentElement();",
    "  [PreserveSig] int get_CurrentIsPassword(out int retVal);",
    "  void get_CurrentNativeWindowHandle(); void get_CurrentItemType(); void get_CurrentIsOffscreen(); void get_CurrentOrientation();",
    "  void get_CurrentFrameworkId(); void get_CurrentIsRequiredForForm(); void get_CurrentItemStatus();",
    "  [PreserveSig] int get_CurrentBoundingRectangle(out TagRect retVal);",
    "}",
    "",
    "[ComVisible(true), ClassInterface(ClassInterfaceType.None)]",
    "public sealed class TpFocusHandler : IUIAutomationFocusChangedEventHandler {",
    "  public int HandleFocusChangedEvent(IUIAutomationElement sender) {",
    "    try { TpPetInput.OnFocusChanged(sender); } catch {}",
    "    finally { if (sender != null) try { Marshal.ReleaseComObject(sender); } catch {} }",
    "    return 0;",
    "  }",
    "}",
    "",
    "public static class TpPetInput {",
    "  private const int UIA_EditControlTypeId = 50004;",
    "  private const uint WM_INPUT = 0x00FF;",
    "  private const uint WM_TIMER = 0x0113;",
    "  private const uint WM_QUIT = 0x0012;",
    "  private const uint WM_APP_TOP = 0x8001;",
    "  private const uint RID_INPUT = 0x10000003;",
    "  private const uint RIDEV_INPUTSINK = 0x00000100;",
    "  private const uint RIM_TYPEMOUSE = 0;",
    "  private const uint RIM_TYPEKEYBOARD = 1;",
    "  private const uint EVENT_SYSTEM_FOREGROUND = 0x0003;",
    "  private const uint EVENT_SYSTEM_SWITCHEND = 0x0015;",
    "  private const uint WINEVENT_OUTOFCONTEXT = 0x0000;",
    "  private const uint WINEVENT_SKIPOWNPROCESS = 0x0002;",
    "  private const uint GW_HWNDPREV = 3;",
    "  private const int GWL_EXSTYLE = -20;",
    "  private const int WS_EX_TOPMOST = 0x00000008;",
    "  private const uint SWP_NOSIZE = 0x0001;",
    "  private const uint SWP_NOMOVE = 0x0002;",
    "  private const uint SWP_NOACTIVATE = 0x0010;",
    "  private const uint SWP_NOOWNERZORDER = 0x0200;",
    "  private const uint SWP_ASYNCWINDOWPOS = 0x4000;",
    "  private const int DWMWA_CLOAKED = 14;",
    "  private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);",
    "  private static readonly IntPtr HWND_MESSAGE = new IntPtr(-3);",
    "  private static readonly IntPtr TIMER_POLL = new IntPtr(1);",
    "  private static readonly IntPtr TIMER_TOP_FAST = new IntPtr(2);",
    "  private static readonly IntPtr TIMER_TOP_LATE = new IntPtr(3);",
    "",
    "  private delegate IntPtr WndProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);",
    "  private delegate void WinEventDelegate(IntPtr hWinEventHook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint dwEventThread, uint dwmsEventTime);",
    "",
    "  [StructLayout(LayoutKind.Sequential)] private struct RECT { public int L, T, R, B; }",
    "  [StructLayout(LayoutKind.Sequential)] private struct POINT { public int X, Y; }",
    "  [StructLayout(LayoutKind.Sequential)] private struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public POINT pt; }",
    "  [StructLayout(LayoutKind.Sequential)] private struct GUITHREADINFO { public int cbSize, flags; public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret; public RECT rcCaret; }",
    "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] private struct WNDCLASSEXW { public uint cbSize, style; public WndProc lpfnWndProc; public int cbClsExtra, cbWndExtra; public IntPtr hInstance, hIcon, hCursor, hbrBackground; public string lpszMenuName, lpszClassName; public IntPtr hIconSm; }",
    "  [StructLayout(LayoutKind.Sequential)] private struct RAWINPUTDEVICE { public ushort usUsagePage, usUsage; public uint dwFlags; public IntPtr hwndTarget; }",
    "  [StructLayout(LayoutKind.Sequential)] private struct RAWINPUTHEADER { public uint dwType, dwSize; public IntPtr hDevice, wParam; }",
    "",
    "  [DllImport(\"user32.dll\")] private static extern short GetAsyncKeyState(int vKey);",
    "  [DllImport(\"user32.dll\")] private static extern IntPtr GetForegroundWindow();",
    "  [DllImport(\"user32.dll\")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);",
    "  [DllImport(\"user32.dll\")] private static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);",
    "  [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] private static extern int GetClassNameW(IntPtr hWnd, StringBuilder sb, int maxCount);",
    "  [DllImport(\"user32.dll\", EntryPoint = \"GetWindowLongW\")] private static extern int GetWindowLongW(IntPtr hWnd, int nIndex);",
    "  [DllImport(\"user32.dll\")] private static extern bool IsWindow(IntPtr hWnd);",
    "  [DllImport(\"user32.dll\")] private static extern bool IsWindowVisible(IntPtr hWnd);",
    "  [DllImport(\"user32.dll\")] private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);",
    "  [DllImport(\"user32.dll\")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);",
    "  [DllImport(\"user32.dll\")] private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);",
    "  [DllImport(\"user32.dll\")] private static extern uint MapVirtualKeyW(uint uCode, uint uMapType);",
    "  [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] private static extern ushort RegisterClassExW(ref WNDCLASSEXW lpwcx);",
    "  [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] private static extern IntPtr CreateWindowExW(uint exStyle, string cls, string title, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);",
    "  [DllImport(\"user32.dll\")] private static extern bool DestroyWindow(IntPtr hWnd);",
    "  [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] private static extern IntPtr DefWindowProcW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);",
    "  [DllImport(\"user32.dll\")] private static extern bool RegisterRawInputDevices(RAWINPUTDEVICE[] pRawInputDevices, uint uiNumDevices, uint cbSize);",
    "  [DllImport(\"user32.dll\")] private static extern uint GetRawInputData(IntPtr hRawInput, uint uiCommand, IntPtr pData, ref uint pcbSize, uint cbSizeHeader);",
    "  [DllImport(\"user32.dll\")] private static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr hmod, WinEventDelegate proc, uint idProcess, uint idThread, uint dwFlags);",
    "  [DllImport(\"user32.dll\")] private static extern bool UnhookWinEvent(IntPtr hHook);",
    "  [DllImport(\"user32.dll\")] private static extern IntPtr SetTimer(IntPtr hWnd, IntPtr nIDEvent, uint uElapse, IntPtr lpTimerFunc);",
    "  [DllImport(\"user32.dll\")] private static extern bool KillTimer(IntPtr hWnd, IntPtr uIDEvent);",
    "  [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] private static extern int GetMessageW(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);",
    "  [DllImport(\"user32.dll\")] private static extern bool TranslateMessage(ref MSG lpMsg);",
    "  [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] private static extern IntPtr DispatchMessageW(ref MSG lpMsg);",
    "  [DllImport(\"user32.dll\")] private static extern void PostQuitMessage(int nExitCode);",
    "  [DllImport(\"user32.dll\")] private static extern bool PostMessageW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);",
    "  [DllImport(\"user32.dll\")] private static extern bool PostThreadMessageW(uint idThread, uint msg, IntPtr wParam, IntPtr lParam);",
    "  [DllImport(\"kernel32.dll\")] private static extern uint GetCurrentThreadId();",
    "  [DllImport(\"kernel32.dll\", SetLastError = true)] private static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);",
    "  [DllImport(\"kernel32.dll\", CharSet = CharSet.Unicode)] private static extern IntPtr GetModuleHandleW(string lpModuleName);",
    "  [DllImport(\"kernel32.dll\")] private static extern bool SetProcessWorkingSetSizeEx(IntPtr hProcess, IntPtr min, IntPtr max, uint flags);",
    "  [DllImport(\"dwmapi.dll\")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);",
    "",
    "  private static volatile bool _stop = false;",
    "  private static volatile bool _isPw = false;",
    "  private static volatile bool _inputOn = true;",
    "  private static int _pwClearStreak = 0;",
    "  private static readonly object _pwLock = new object();",
    "  private static readonly object _lk = new object();",
    "  private static readonly object _stateLock = new object();",
    "  private static readonly object _topLock = new object();",
    "  private static IntPtr _lastFg = IntPtr.Zero;",
    "  private static IntPtr _lastFocus = IntPtr.Zero;",
    "  private static IUIAutomation _uia = null;",
    "  private static int _ppid = 0;",
    "  private static uint _msgThreadId = 0;",
    "  private static IntPtr _msgHwnd = IntPtr.Zero;",
    "  private static bool _rawOk = false;",
    "  private static int[] _vks = new int[0];",
    "  private static readonly Dictionary<int, int> _vkIndex = new Dictionary<int, int>();",
    "  private static bool[] _prev = new bool[0];",
    "  private static bool[] _sentHold = new bool[0];",
    "  private static int[] _lastRawTick = new int[0];",
    "  private static bool _pL = false, _pR = false;",
    "  private static int _lastRawMouseTick = 0;",
    "  private static int _rawDx = 0, _rawDy = 0;",
    "  private static IntPtr _rawBuf = IntPtr.Zero;",
    "  private static int _rawBufCap = 0;",
    "  private static readonly int _rawHdrSize = Marshal.SizeOf(typeof(RAWINPUTHEADER));",
    "  private static IntPtr[] _topHwnds = new IntPtr[0];",
    "  private static int _pollTicks = 0, _topTicks = 0, _bootTicks = 0;",
    "  private static WndProc _wndProcDel;",
    "  private static WinEventDelegate _winEventDel;",
    "",
    "  private static TextReader _in = null;",
    "  private static TextWriter _out = null;",
    "  private static bool _pipeMode = false;",
    "  private static void Emit(string s) { lock (_lk) { try { _out.WriteLine(s); _out.Flush(); } catch { _stop = true; } } }",
    "  // 提权运行时标准输入输出接不过来，改连主程序的命名管道。先核对管道属于主程序，再报口令；匿名级别，不让对方借用这边的身份。",
    "  private static bool ConnectPipe(string name, string token) {",
    "    try {",
    "      var pipe = new NamedPipeClientStream(\".\", name, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.Anonymous);",
    "      pipe.Connect(15000);",
    "      uint owner;",
    "      if (_ppid <= 0 || !GetNamedPipeServerProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out owner) || owner != (uint)_ppid) { pipe.Dispose(); return false; }",
    "      _in = new StreamReader(pipe, new UTF8Encoding(false));",
    "      _out = new StreamWriter(pipe, new UTF8Encoding(false));",
    "      _pipeMode = true;",
    "      Emit(token);",
    "      return !_stop;",
    "    } catch { return false; }",
    "  }",
    "  private static void TrimWorkingSet() {",
    "    try { GC.Collect(); GC.WaitForPendingFinalizers(); GC.Collect(); SetProcessWorkingSetSizeEx(Process.GetCurrentProcess().Handle, (IntPtr)(-1), (IntPtr)(-1), 0); } catch {}",
    "  }",
    "  private static void SetPw(bool v) {",
    "    string msg = null;",
    "    lock (_pwLock) {",
    "      if (v) { _pwClearStreak = 0; if (!_isPw) { _isPw = true; msg = \"{\\\"t\\\":\\\"pw\\\",\\\"v\\\":true}\"; } }",
    "      else if (_isPw) { if (++_pwClearStreak >= 2) { _pwClearStreak = 0; _isPw = false; msg = \"{\\\"t\\\":\\\"pw\\\",\\\"v\\\":false}\"; } }",
    "    }",
    "    if (msg != null && _inputOn) Emit(msg);",
    "  }",
    "  private static bool IsClassicEditClass(string cls) {",
    "    if (string.IsNullOrEmpty(cls)) return false;",
    "    string lo = cls.ToLowerInvariant();",
    "    return lo == \"edit\" || lo.StartsWith(\"richedit\") || lo == \"tedit\" || lo == \"tmaskedit\" || lo == \"wedit\" || (lo.StartsWith(\"thunder\") && lo.Contains(\"textbox\"));",
    "  }",
    "  private static bool ClassicWin32IsPassword() {",
    "    try {",
    "      IntPtr fg = GetForegroundWindow(); if (fg == IntPtr.Zero) return false;",
    "      uint dummy; uint tid = GetWindowThreadProcessId(fg, out dummy); if (tid == 0) return false;",
    "      var info = new GUITHREADINFO(); info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));",
    "      if (!GetGUIThreadInfo(tid, ref info) || info.hwndFocus == IntPtr.Zero) return false;",
    "      var sb = new StringBuilder(128);",
    "      int n = GetClassNameW(info.hwndFocus, sb, sb.Capacity); if (n <= 0) return false;",
    "      if (!IsClassicEditClass(sb.ToString(0, n))) return false;",
    "      int style = GetWindowLongW(info.hwndFocus, -16);",
    "      return (style & 0x0020) != 0 && (style & 0x0004) == 0;",
    "    } catch { return false; }",
    "  }",
    "  private static bool ElementIsRealPassword(IUIAutomationElement el) {",
    "    if (el == null) return false;",
    "    try {",
    "      int pw; if (el.get_CurrentIsPassword(out pw) != 0 || pw == 0) return false;",
    "      int ct; if (el.get_CurrentControlType(out ct) != 0 || ct != UIA_EditControlTypeId) return false;",
    "      TagRect rc; if (el.get_CurrentBoundingRectangle(out rc) != 0) return false;",
    "      int h = rc.Bottom - rc.Top;",
    "      return h >= 8 && h <= 140;",
    "    } catch { return false; }",
    "  }",
    "  public static void OnFocusChanged(IUIAutomationElement sender) {",
    "    if (_stop || !_inputOn) return;",
    "    try {",
    "      if (ClassicWin32IsPassword()) { SetPw(true); return; }",
    "      SetPw(ElementIsRealPassword(sender));",
    "    } catch { PollFocus(true); }",
    "  }",
    "  private static void PollFocus(bool forceUia) {",
    "    if (!_inputOn) return;",
    "    try {",
    "      IntPtr fg = GetForegroundWindow();",
    "      IntPtr focusHwnd = IntPtr.Zero;",
    "      if (fg != IntPtr.Zero) {",
    "        uint dummy; uint tid = GetWindowThreadProcessId(fg, out dummy);",
    "        if (tid != 0) {",
    "          var info = new GUITHREADINFO(); info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));",
    "          if (GetGUIThreadInfo(tid, ref info)) focusHwnd = info.hwndFocus;",
    "        }",
    "      }",
    "      if (focusHwnd != IntPtr.Zero) {",
    "        var sb = new StringBuilder(128);",
    "        int n = GetClassNameW(focusHwnd, sb, sb.Capacity);",
    "        if (n > 0 && IsClassicEditClass(sb.ToString(0, n))) {",
    "          int style = GetWindowLongW(focusHwnd, -16);",
    "          if ((style & 0x0020) != 0 && (style & 0x0004) == 0) { lock (_pwLock) { _lastFg = fg; _lastFocus = focusHwnd; } SetPw(true); return; }",
    "        }",
    "      }",
    "      bool shouldCheck;",
    "      lock (_pwLock) {",
    "        bool changed = fg != _lastFg || focusHwnd != _lastFocus;",
    "        _lastFg = fg; _lastFocus = focusHwnd;",
    "        shouldCheck = changed || forceUia || _isPw;",
    "      }",
    "      if (!shouldCheck) return;",
    "      IUIAutomation uia = _uia;",
    "      if (uia == null) { SetPw(false); return; }",
    "      IUIAutomationElement el = null;",
    "      try {",
    "        if (uia.GetFocusedElement(out el) == 0 && el != null) SetPw(ElementIsRealPassword(el));",
    "        else SetPw(false);",
    "      } finally {",
    "        if (el != null) try { Marshal.ReleaseComObject(el); } catch {}",
    "      }",
    "    } catch { SetPw(false); }",
    "  }",
    "  private static int NormalizeRawVk(int vk, int makeCode, int flags) {",
    "    if (vk == 0x10) {",
    "      uint mapped = MapVirtualKeyW((uint)makeCode, 3);",
    "      if (mapped == 0xA0 || mapped == 0xA1) return (int)mapped;",
    "      return makeCode == 0x36 ? 0xA1 : 0xA0;",
    "    }",
    "    if (vk == 0x11) return (flags & 2) != 0 ? 0xA3 : 0xA2;",
    "    if (vk == 0x12) return (flags & 2) != 0 ? 0xA5 : 0xA4;",
    "    return vk;",
    "  }",
    "  private static void HandleRawInput(IntPtr lParam) {",
    "    if (!_inputOn) return;",
    "    uint size = 0;",
    "    if (GetRawInputData(lParam, RID_INPUT, IntPtr.Zero, ref size, (uint)_rawHdrSize) != 0 || size == 0 || size > 4096) return;",
    "    if (size > (uint)_rawBufCap) {",
    "      if (_rawBuf != IntPtr.Zero) Marshal.FreeHGlobal(_rawBuf);",
    "      _rawBufCap = (int)size;",
    "      _rawBuf = Marshal.AllocHGlobal(_rawBufCap);",
    "    }",
    "    if (GetRawInputData(lParam, RID_INPUT, _rawBuf, ref size, (uint)_rawHdrSize) != size) return;",
    "    uint dwType = (uint)Marshal.ReadInt32(_rawBuf, 0);",
    "    int nowTick = Environment.TickCount;",
    "    if (dwType == RIM_TYPEKEYBOARD && size >= (uint)(_rawHdrSize + 12)) {",
    "      int makeCode = (ushort)Marshal.ReadInt16(_rawBuf, _rawHdrSize + 0);",
    "      int flags = (ushort)Marshal.ReadInt16(_rawBuf, _rawHdrSize + 2);",
    "      int rawVk = (ushort)Marshal.ReadInt16(_rawBuf, _rawHdrSize + 6);",
    "      if (rawVk == 0 || rawVk == 0xFF) return;",
    "      int vk = NormalizeRawVk(rawVk, makeCode, flags);",
    "      int idx;",
    "      if (!_vkIndex.TryGetValue(vk, out idx)) return;",
    "      bool isUp = (flags & 1) != 0;",
    "      bool pw = _isPw;",
    "      string emit = null;",
    "      lock (_stateLock) {",
    "        _lastRawTick[idx] = nowTick;",
    "        if (!isUp) {",
    "          if (!_prev[idx]) {",
    "            _prev[idx] = true;",
    "            if (!pw) { _sentHold[idx] = true; emit = \"{\\\"t\\\":\\\"k\\\",\\\"vk\\\":\" + vk + \",\\\"h\\\":1}\"; }",
    "          } else if (pw && _sentHold[idx]) {",
    "            _sentHold[idx] = false;",
    "          }",
    "        } else {",
    "          if (_prev[idx]) {",
    "            _prev[idx] = false;",
    "            if (_sentHold[idx]) { _sentHold[idx] = false; if (!pw) emit = \"{\\\"t\\\":\\\"ku\\\",\\\"vk\\\":\" + vk + \"}\"; }",
    "          }",
    "        }",
    "      }",
    "      if (emit != null) Emit(emit);",
    "    } else if (dwType == RIM_TYPEMOUSE && size >= (uint)(_rawHdrSize + 20)) {",
    "      int usFlags = (ushort)Marshal.ReadInt16(_rawBuf, _rawHdrSize + 0);",
    "      int btnFlags = (ushort)Marshal.ReadInt16(_rawBuf, _rawHdrSize + 4);",
    "      int lastX = Marshal.ReadInt32(_rawBuf, _rawHdrSize + 12);",
    "      int lastY = Marshal.ReadInt32(_rawBuf, _rawHdrSize + 16);",
    "      if ((usFlags & 1) == 0 && (lastX != 0 || lastY != 0)) {",
    "        Interlocked.Add(ref _rawDx, lastX); Interlocked.Add(ref _rawDy, lastY);",
    "      }",
    "      if ((btnFlags & 0x000F) != 0) {",
    "        string emit1 = null, emit2 = null;",
    "        lock (_stateLock) {",
    "          _lastRawMouseTick = nowTick;",
    "          bool nL = _pL, nR = _pR;",
    "          if ((btnFlags & 0x0001) != 0) nL = true;",
    "          if ((btnFlags & 0x0004) != 0) nR = true;",
    "          if (nL != _pL || nR != _pR) { _pL = nL; _pR = nR; emit1 = \"{\\\"t\\\":\\\"m\\\",\\\"l\\\":\" + (nL ? \"1\" : \"0\") + \",\\\"r\\\":\" + (nR ? \"1\" : \"0\") + \"}\"; }",
    "          bool uL = _pL, uR = _pR;",
    "          if ((btnFlags & 0x0002) != 0) uL = false;",
    "          if ((btnFlags & 0x0008) != 0) uR = false;",
    "          if (uL != _pL || uR != _pR) { _pL = uL; _pR = uR; emit2 = \"{\\\"t\\\":\\\"m\\\",\\\"l\\\":\" + (uL ? \"1\" : \"0\") + \",\\\"r\\\":\" + (uR ? \"1\" : \"0\") + \"}\"; }",
    "        }",
    "        if (emit1 != null) Emit(emit1);",
    "        if (emit2 != null) Emit(emit2);",
    "      }",
    "    }",
    "  }",
    "  private static void PollTimerTick() {",
    "    if (_stop) { PostQuitMessage(0); return; }",
    "    if (_bootTicks < 130 && ++_bootTicks == 125) TrimWorkingSet();",
    "    if (_inputOn) {",
    "      int dx = Interlocked.Exchange(ref _rawDx, 0);",
    "      int dy = Interlocked.Exchange(ref _rawDy, 0);",
    "      if (dx != 0 || dy != 0) Emit(\"{\\\"t\\\":\\\"md\\\",\\\"dx\\\":\" + dx + \",\\\"dy\\\":\" + dy + \"}\");",
    "      int nowTick = Environment.TickCount;",
    "      bool cL = (GetAsyncKeyState(0x01) & 0x8000) != 0, cR = (GetAsyncKeyState(0x02) & 0x8000) != 0;",
    "      string mouseEmit = null;",
    "      lock (_stateLock) {",
    "        int mouseAge = unchecked(nowTick - _lastRawMouseTick);",
    "        if (!_rawOk || mouseAge > 120) {",
    "          if (cL != _pL || cR != _pR) { _pL = cL; _pR = cR; mouseEmit = \"{\\\"t\\\":\\\"m\\\",\\\"l\\\":\" + (cL ? \"1\" : \"0\") + \",\\\"r\\\":\" + (cR ? \"1\" : \"0\") + \"}\"; }",
    "        }",
    "      }",
    "      if (mouseEmit != null) Emit(mouseEmit);",
    "      bool pw = _isPw;",
    "      for (int i = 0; i < _vks.Length; i++) {",
    "        short st = GetAsyncKeyState(_vks[i]);",
    "        bool down = (st & 0x8000) != 0;",
    "        bool pressedSince = (st & 0x0001) != 0;",
    "        string emit = null;",
    "        lock (_stateLock) {",
    "          int age = unchecked(nowTick - _lastRawTick[i]);",
    "          if (!_prev[i] && down) {",
    "            if (!_rawOk || age > 60) {",
    "              _prev[i] = true;",
    "              if (!pw) { _sentHold[i] = true; emit = \"{\\\"t\\\":\\\"k\\\",\\\"vk\\\":\" + _vks[i] + \",\\\"h\\\":1}\"; }",
    "            }",
    "          } else if (!_prev[i] && !down && pressedSince) {",
    "            if (!_rawOk && !pw) emit = \"{\\\"t\\\":\\\"k\\\",\\\"vk\\\":\" + _vks[i] + \"}\";",
    "          } else if (_prev[i] && !down) {",
    "            if (!_rawOk || age > 120) {",
    "              _prev[i] = false;",
    "              if (_sentHold[i]) { _sentHold[i] = false; if (!pw) emit = \"{\\\"t\\\":\\\"ku\\\",\\\"vk\\\":\" + _vks[i] + \"}\"; }",
    "            }",
    "          } else if (_prev[i] && down && pw && _sentHold[i]) {",
    "            _sentHold[i] = false;",
    "          }",
    "        }",
    "        if (emit != null) Emit(emit);",
    "      }",
    "    }",
    "    if (++_topTicks >= 62) { _topTicks = 0; EnforceTopmost(false); }",
    "    if (++_pollTicks >= 50) {",
    "      _pollTicks = 0;",
    "      if (_ppid > 0) {",
    "        try { using (var p = Process.GetProcessById(_ppid)) { if (p == null || p.HasExited) { _stop = true; PostQuitMessage(0); } } } catch { _stop = true; PostQuitMessage(0); }",
    "      }",
    "    }",
    "  }",
    "  private static bool IsPopupMenu(IntPtr h) {",
    "    if (h == IntPtr.Zero) return false;",
    "    var sb = new StringBuilder(64);",
    "    int n = GetClassNameW(h, sb, sb.Capacity);",
    "    if (n <= 0) return false;",
    "    string cls = sb.ToString(0, n);",
    "    return cls == \"#32768\" || cls == \"DropDown\" || cls == \"Popup\" || cls == \"TaskSwitcherWnd\" || cls == \"MultitaskingViewFrame\" || cls == \"XamlExplorerHostIslandWindow\";",
    "  }",
    "  private static bool IsCloaked(IntPtr h) {",
    "    int cloaked = 0;",
    "    try { return DwmGetWindowAttribute(h, DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0; } catch { return false; }",
    "  }",
    "  private static bool IsOwnHwnd(IntPtr h, IntPtr[] list) {",
    "    for (int i = 0; i < list.Length; i++) if (list[i] == h) return true;",
    "    return false;",
    "  }",
    "  private static bool IsTopmostStyle(IntPtr h) { return (GetWindowLongW(h, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0; }",
    "  private static bool IsOwnOtherTopmost(IntPtr h) {",
    "    if (_ppid <= 0 || h == IntPtr.Zero) return false;",
    "    uint pid; GetWindowThreadProcessId(h, out pid);",
    "    return pid == (uint)_ppid && IsTopmostStyle(h);",
    "  }",
    "  private static bool ShouldPromote(IntPtr[] list, bool force) {",
    "    IntPtr pet = IntPtr.Zero;",
    "    for (int i = 0; i < list.Length; i++) { if (IsWindow(list[i]) && IsWindowVisible(list[i])) { pet = list[i]; break; } }",
    "    if (pet == IntPtr.Zero) return false;",
    "    IntPtr fg = GetForegroundWindow();",
    "    if (IsPopupMenu(fg) || (!IsOwnHwnd(fg, list) && IsOwnOtherTopmost(fg))) return false;",
    "    if (!IsTopmostStyle(pet)) return true;",
    "    RECT petRc;",
    "    bool hasPetRc = GetWindowRect(pet, out petRc);",
    "    IntPtr cur = GetWindow(pet, GW_HWNDPREV);",
    "    bool covered = false;",
    "    for (int steps = 0; cur != IntPtr.Zero && steps < 64; steps++, cur = GetWindow(cur, GW_HWNDPREV)) {",
    "      if (!IsWindowVisible(cur) || IsOwnHwnd(cur, list) || IsCloaked(cur)) continue;",
    "      if (IsPopupMenu(cur) || IsOwnOtherTopmost(cur)) return false;",
    "      if (cur == fg) { covered = true; break; }",
    "      RECT rc;",
    "      if (hasPetRc && GetWindowRect(cur, out rc) && rc.R > rc.L && rc.B > rc.T && petRc.L < rc.R && petRc.R > rc.L && petRc.T < rc.B && petRc.B > rc.T) {",
    "        covered = true; break;",
    "      }",
    "    }",
    "    return force || covered;",
    "  }",
    "  private static void EnforceTopmost(bool force) {",
    "    IntPtr[] list;",
    "    lock (_topLock) { list = _topHwnds; }",
    "    if (list == null || list.Length == 0) return;",
    "    if (!ShouldPromote(list, force)) return;",
    "    const uint flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS;",
    "    for (int i = 0; i < list.Length; i++) {",
    "      IntPtr h = list[i];",
    "      if (h != IntPtr.Zero && IsWindow(h) && IsWindowVisible(h)) SetWindowPos(h, HWND_TOPMOST, 0, 0, 0, 0, flags);",
    "    }",
    "  }",
    "  private static void OnWinEvent(IntPtr hook, uint evType, IntPtr hwnd, int idObj, int idChild, uint thr, uint time) {",
    "    if (_stop || _msgHwnd == IntPtr.Zero) return;",
    "    IntPtr[] list;",
    "    lock (_topLock) { list = _topHwnds; }",
    "    if (list == null || list.Length == 0) return;",
    "    SetTimer(_msgHwnd, TIMER_TOP_FAST, 50, IntPtr.Zero);",
    "    SetTimer(_msgHwnd, TIMER_TOP_LATE, 260, IntPtr.Zero);",
    "  }",
    "  private static IntPtr MessageWndProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam) {",
    "    if (msg == WM_INPUT) { HandleRawInput(lParam); return IntPtr.Zero; }",
    "    if (msg == WM_TIMER) {",
    "      if (wParam == TIMER_POLL) { PollTimerTick(); return IntPtr.Zero; }",
    "      if (wParam == TIMER_TOP_FAST) { KillTimer(hWnd, TIMER_TOP_FAST); EnforceTopmost(true); return IntPtr.Zero; }",
    "      if (wParam == TIMER_TOP_LATE) { KillTimer(hWnd, TIMER_TOP_LATE); EnforceTopmost(false); return IntPtr.Zero; }",
    "    }",
    "    if (msg == WM_APP_TOP) { EnforceTopmost(true); return IntPtr.Zero; }",
    "    return DefWindowProcW(hWnd, msg, wParam, lParam);",
    "  }",
    "  private static void ParseStdinCommand(string line) {",
    "    if (string.IsNullOrEmpty(line)) return;",
    "    if (line == \"ping\") { Emit(\"{\\\"t\\\":\\\"pong\\\"}\"); return; }",
    "    if (line == \"input 1\" || line == \"input 0\") {",
    "      bool next = line == \"input 1\";",
    "      _inputOn = next;",
    "      if (!next) {",
    "        lock (_stateLock) {",
    "          for (int i = 0; i < _sentHold.Length; i++) _sentHold[i] = false;",
    "        }",
    "        Interlocked.Exchange(ref _rawDx, 0); Interlocked.Exchange(ref _rawDy, 0);",
    "        lock (_pwLock) { _isPw = false; _pwClearStreak = 0; }",
    "      }",
    "      return;",
    "    }",
    "    if (line == \"top\" || line.StartsWith(\"top \")) {",
    "      var next = new List<IntPtr>();",
    "      if (line.Length > 4) {",
    "        string[] parts = line.Substring(4).Split(' ');",
    "        for (int i = 0; i < parts.Length; i++) {",
    "          long val;",
    "          if (!long.TryParse(parts[i], out val) || val == 0) continue;",
    "          if (_pipeMode) { uint own; GetWindowThreadProcessId(new IntPtr(val), out own); if (own != (uint)_ppid) continue; }",
    "          next.Add(new IntPtr(val));",
    "        }",
    "      }",
    "      lock (_topLock) { _topHwnds = next.ToArray(); }",
    "      if (next.Count > 0 && _msgHwnd != IntPtr.Zero) PostMessageW(_msgHwnd, WM_APP_TOP, IntPtr.Zero, IntPtr.Zero);",
    "    }",
    "  }",
    "  public static void Main(string[] args) {",
    "    try { Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.AboveNormal; } catch {}",
    "    try { Thread.CurrentThread.Priority = ThreadPriority.AboveNormal; } catch {}",
    "    if (args.Length > 0) int.TryParse(args[0], out _ppid);",
    "    if (args.Length > 3) { if (!ConnectPipe(args[2], args[3])) return; }",
    "    else { Console.OutputEncoding = new UTF8Encoding(false); _in = Console.In; _out = Console.Out; }",
    "    if (args.Length > 1 && !string.IsNullOrEmpty(args[1])) {",
    "      string[] parts = args[1].Split(',');",
    "      _vks = new int[parts.Length];",
    "      for (int i = 0; i < parts.Length; i++) {",
    "        int.TryParse(parts[i], out _vks[i]);",
    "        if (_vks[i] > 0 && !_vkIndex.ContainsKey(_vks[i])) _vkIndex[_vks[i]] = i;",
    "      }",
    "    }",
    "    _prev = new bool[_vks.Length];",
    "    _sentHold = new bool[_vks.Length];",
    "    _lastRawTick = new int[_vks.Length];",
    "    for (int i = 0; i < _vks.Length; i++) _prev[i] = (GetAsyncKeyState(_vks[i]) & 0x8000) != 0;",
    "    _pL = (GetAsyncKeyState(0x01) & 0x8000) != 0; _pR = (GetAsyncKeyState(0x02) & 0x8000) != 0;",
    "    _msgThreadId = GetCurrentThreadId();",
    "    var tIn = new Thread(() => {",
    "      try {",
    "        while (!_stop) {",
    "          string line = _in.ReadLine();",
    "          if (line == null) break;",
    "          ParseStdinCommand(line.Trim());",
    "        }",
    "      } catch {}",
    "      _stop = true;",
    "      if (_msgThreadId != 0) PostThreadMessageW(_msgThreadId, WM_QUIT, IntPtr.Zero, IntPtr.Zero);",
    "    });",
    "    tIn.IsBackground = true; tIn.Start();",
    "    var tUia = new Thread(() => {",
    "      IUIAutomation uia = null;",
    "      TpFocusHandler h = null;",
    "      try {",
    "        uia = (IUIAutomation)new CUIAutomationClass();",
    "        _uia = uia;",
    "        h = new TpFocusHandler();",
    "        uia.AddFocusChangedEventHandler(IntPtr.Zero, h);",
    "      } catch {}",
    "      PollFocus(true);",
    "      int uiaTick = 0;",
    "      while (!_stop) { Thread.Sleep(450); if (_stop) break; if (_inputOn) PollFocus(++uiaTick % 5 == 0); }",
    "      _uia = null;",
    "      if (uia != null) {",
    "        try { if (h != null) uia.RemoveFocusChangedEventHandler(h); } catch {}",
    "        try { Marshal.ReleaseComObject(uia); } catch {}",
    "      }",
    "    });",
    "    tUia.IsBackground = true; tUia.SetApartmentState(ApartmentState.MTA); tUia.Start();",
    "    IntPtr hInst = GetModuleHandleW(null);",
    "    _wndProcDel = new WndProc(MessageWndProc);",
    "    var wc = new WNDCLASSEXW { cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEXW)), lpfnWndProc = _wndProcDel, hInstance = hInst, lpszClassName = \"TpPetRawInputWnd\" };",
    "    RegisterClassExW(ref wc);",
    "    _msgHwnd = CreateWindowExW(0, \"TpPetRawInputWnd\", \"\", 0, 0, 0, 0, 0, HWND_MESSAGE, IntPtr.Zero, hInst, IntPtr.Zero);",
    "    if (_msgHwnd != IntPtr.Zero) {",
    "      var rids = new RAWINPUTDEVICE[] {",
    "        new RAWINPUTDEVICE { usUsagePage = 0x01, usUsage = 0x06, dwFlags = RIDEV_INPUTSINK, hwndTarget = _msgHwnd },",
    "        new RAWINPUTDEVICE { usUsagePage = 0x01, usUsage = 0x02, dwFlags = RIDEV_INPUTSINK, hwndTarget = _msgHwnd },",
    "      };",
    "      _rawOk = RegisterRawInputDevices(rids, (uint)rids.Length, (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICE)));",
    "      SetTimer(_msgHwnd, TIMER_POLL, 16, IntPtr.Zero);",
    "    }",
    "    _winEventDel = new WinEventDelegate(OnWinEvent);",
    "    IntPtr hFgHook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, _winEventDel, 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);",
    "    IntPtr hSwHook = SetWinEventHook(EVENT_SYSTEM_SWITCHEND, EVENT_SYSTEM_SWITCHEND, IntPtr.Zero, _winEventDel, 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);",
    "    Emit(\"{\\\"t\\\":\\\"ready\\\",\\\"raw\\\":\" + (_rawOk ? \"1\" : \"0\") + \"}\");",
    "    TrimWorkingSet();",
    "    try {",
    "      if (_msgHwnd != IntPtr.Zero) {",
    "        MSG msg;",
    "        while (!_stop && GetMessageW(out msg, IntPtr.Zero, 0, 0) > 0) {",
    "          TranslateMessage(ref msg);",
    "          DispatchMessageW(ref msg);",
    "        }",
    "      } else {",
    "        while (!_stop) { Thread.Sleep(16); PollTimerTick(); }",
    "      }",
    "    } finally {",
    "      if (hFgHook != IntPtr.Zero) UnhookWinEvent(hFgHook);",
    "      if (hSwHook != IntPtr.Zero) UnhookWinEvent(hSwHook);",
    "      if (_msgHwnd != IntPtr.Zero) { KillTimer(_msgHwnd, TIMER_POLL); KillTimer(_msgHwnd, TIMER_TOP_FAST); KillTimer(_msgHwnd, TIMER_TOP_LATE); DestroyWindow(_msgHwnd); }",
    "      if (_rawBuf != IntPtr.Zero) { Marshal.FreeHGlobal(_rawBuf); _rawBuf = IntPtr.Zero; }",
    "    }",
    "  }",
    "}",
  ].join("\n");
}

const helperHash = (source: string) => crypto.createHash("sha256").update(source, "utf8").digest("hex");

/** 提权监听程序放的目录：普通权限不可写，避免程序被替换后以管理员身份运行。 */
const ELEVATED_DIR = "TokenPulse Input";
const psQuote = (value: string) => `'${value.replace(/'/g, "''")}'`;
const psEncode = (script: string) => Buffer.from(script, "utf16le").toString("base64");

/**
 * 在管理员 PowerShell 里跑的安装脚本：源码先整份读进内存核对哈希，再写进受保护目录里编译，中途被换掉也不会生效。
 * dir 只给测试用；平时由系统接口取 Program Files，不信环境变量。
 */
export function buildElevatedInstallScript(opts: { sourceFile: string; sha256: string; exeName: string; args: string[]; dir?: string }): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$bytes = [IO.File]::ReadAllBytes(${psQuote(opts.sourceFile)})`,
    "$sha = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($bytes)).Replace('-', '').ToLower()",
    `if ($sha -ne ${psQuote(opts.sha256)}) { exit 3 }`,
    opts.dir ? `$dir = ${psQuote(opts.dir)}` : `$dir = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) ${psQuote(ELEVATED_DIR)}`,
    "$null = [IO.Directory]::CreateDirectory($dir)",
    "$env:TEMP = $dir; $env:TMP = $dir",
    `$exe = Join-Path $dir ${psQuote(opts.exeName)}`,
    "$cs = Join-Path $dir 'helper.cs'",
    "[IO.File]::WriteAllBytes($cs, $bytes)",
    "$csc = Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'csc.exe'",
    "try { & $csc /nologo /optimize+ /target:winexe \"/out:$exe\" $cs | Out-Null; if ($LASTEXITCODE -ne 0) { exit 4 } } finally { Remove-Item -LiteralPath $cs -Force -ErrorAction SilentlyContinue }",
    "Get-ChildItem -LiteralPath $dir -Filter 'tp-pet-input-*.exe' | Where-Object { $_.FullName -ne $exe } | Remove-Item -Force -ErrorAction SilentlyContinue",
    `Start-Process -FilePath $exe -ArgumentList ${psQuote(opts.args.join(" "))}`,
  ].join("\n");
}

/** 请求管理员权限启动一个程序。用户点了「否」返回 denied。 */
function runAsAdmin(file: string, args: string): Promise<"ok" | "denied" | "failed"> {
  const script = [
    "$p = New-Object Diagnostics.ProcessStartInfo",
    `$p.FileName = ${psQuote(file)}`,
    `$p.Arguments = ${psQuote(args)}`,
    "$p.Verb = 'runas'; $p.UseShellExecute = $true; $p.WindowStyle = 'Hidden'",
    "try { $null = [Diagnostics.Process]::Start($p); exit 0 } catch { $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }; if ($e.NativeErrorCode -eq 1223) { exit 5 }; exit 6 }",
  ].join("\n");
  return new Promise((resolve) => {
    execFile(resolvePowerShellExe(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", psEncode(script)], { windowsHide: true, timeout: ELEVATE_WAIT_MS }, (err) => {
      resolve(!err ? "ok" : (err as { code?: unknown }).code === 5 ? "denied" : "failed");
    });
  });
}

/** 等用户在授权窗口里做决定的时间。 */
const ELEVATE_WAIT_MS = 120_000;

/** 以管理员身份启动监听程序。第一次（或程序更新后）先安装再启动，只弹一次授权。 */
async function launchElevatedHelper(args: string[]): Promise<"ok" | "denied" | "failed"> {
  if (process.platform !== "win32") return "failed";
  const source = buildNativeHelperSource();
  const sha256 = helperHash(source);
  const exeName = `tp-pet-input-${sha256.slice(0, 12)}.exe`;
  const installed = path.join(process.env.ProgramW6432 || process.env.ProgramFiles || "C:\\Program Files", ELEVATED_DIR, exeName);
  if (fs.existsSync(installed)) return runAsAdmin(installed, args.join(" "));
  const sourceFile = path.join(dataDir(), "bin", `tp-pet-input-${process.pid}-admin.cs`);
  try {
    fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
    fs.writeFileSync(sourceFile, source, "utf8");
  } catch { return "failed"; }
  setTimeout(() => { try { fs.rmSync(sourceFile, { force: true }); } catch { /* ignore */ } }, ELEVATE_WAIT_MS + 30_000).unref();
  return runAsAdmin(resolvePowerShellExe(), `-NoProfile -NonInteractive -EncodedCommand ${psEncode(buildElevatedInstallScript({ sourceFile, sha256, exeName, args }))}`);
}

export type ElevatedInputState = "off" | "starting" | "on" | "denied" | "failed";

let compilePromise: Promise<string | null> | null = null;
let compiledExeCache: { dir: string; exe: string } | null = null;

/** 将精简 C# 监听程序编译一次并按源码哈希缓存到数据目录 bin/，避免常驻 ~170 MB 的 PowerShell + WPF 进程。 */
export async function ensureNativeHelperExe(): Promise<string | null> {
  if (process.platform !== "win32" || process.env.TOKENPULSE_DESK_PET_PS_FALLBACK === "1") return null;
  const binDir = path.join(dataDir(), "bin");
  const source = buildNativeHelperSource();
  const hash = helperHash(source).slice(0, 12);
  const exeName = `tp-pet-input-${hash}.exe`;
  const exePath = path.join(binDir, exeName);

  if (compiledExeCache && compiledExeCache.dir === binDir && compiledExeCache.exe === exePath) {
    try {
      if (fs.statSync(exePath).size > 0) return exePath;
    } catch { /* 被清理了：重新编译 */ }
  }
  try {
    if (fs.statSync(exePath).size > 0) {
      compiledExeCache = { dir: binDir, exe: exePath };
      return exePath;
    }
  } catch { /* 尚无缓存 */ }

  const csc = resolveCscExe();
  if (!csc) return null;

  if (!compilePromise) {
    compilePromise = new Promise<string | null>((resolve) => {
      try {
        fs.mkdirSync(binDir, { recursive: true });
      } catch {
        resolve(null);
        return;
      }
      const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      const tmpCs = path.join(binDir, `tp-pet-input-${nonce}.cs`);
      const tmpExe = path.join(binDir, `tp-pet-input-${nonce}.exe`);
      const cleanTmp = () => {
        try { fs.rmSync(tmpCs, { force: true }); } catch { /* ignore */ }
        try { fs.rmSync(tmpExe, { force: true }); } catch { /* ignore */ }
      };
      try {
        fs.writeFileSync(tmpCs, source, "utf8");
      } catch {
        cleanTmp();
        resolve(null);
        return;
      }
      execFile(
        csc,
        ["/nologo", "/optimize+", "/target:exe", `/out:${tmpExe}`, tmpCs],
        { windowsHide: true, timeout: 15_000 },
        (err) => {
          try { fs.rmSync(tmpCs, { force: true }); } catch { /* ignore */ }
          if (err) {
            cleanTmp();
            resolve(null);
            return;
          }
          try {
            if (!fs.existsSync(exePath)) {
              fs.renameSync(tmpExe, exePath);
            } else {
              try { fs.rmSync(tmpExe, { force: true }); } catch { /* ignore */ }
            }
            // 清理旧版本缓存的辅助程序（忽略被其他进程占用的）
            try {
              for (const name of fs.readdirSync(binDir)) {
                if (/^tp-pet-input-[a-f0-9]+\.exe$/i.test(name) && name !== exeName) {
                  try { fs.rmSync(path.join(binDir, name), { force: true }); } catch { /* ignore */ }
                }
              }
            } catch { /* ignore */ }
            compiledExeCache = { dir: binDir, exe: exePath };
            resolve(exePath);
          } catch {
            try {
              if (fs.statSync(exePath).size > 0) {
                try { fs.rmSync(tmpExe, { force: true }); } catch { /* ignore */ }
                compiledExeCache = { dir: binDir, exe: exePath };
                resolve(exePath);
                return;
              }
            } catch { /* ignore */ }
            cleanTmp();
            resolve(null);
          }
        },
      );
    }).finally(() => {
      compilePromise = null;
    });
  }
  return compilePromise;
}

/** 回退方案：极少数受限环境无法调用 csc.exe 时，使用独立 PowerShell 进程运行精简 C# 轮询。 */
function buildWindowsHelperScript(parentPid: number): string {
  const vkList = TRACKED_VKS.join(",");
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$ProgressPreference = 'SilentlyContinue'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase",
    "$src = @\"",
    "using System;",
    "using System.Diagnostics;",
    "using System.Runtime.InteropServices;",
    "using System.Threading;",
    "using System.Windows.Automation;",
    "public static class TpPetInput {",
    "  [DllImport(\"user32.dll\")] private static extern short GetAsyncKeyState(int vKey);",
    "  [DllImport(\"user32.dll\")] private static extern IntPtr GetForegroundWindow();",
    "  [DllImport(\"user32.dll\")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);",
    "  [DllImport(\"user32.dll\")] private static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);",
    "  [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] private static extern int GetClassNameW(IntPtr hWnd, System.Text.StringBuilder sb, int maxCount);",
    "  [DllImport(\"user32.dll\", EntryPoint = \"GetWindowLongW\")] private static extern int GetWindowLongW(IntPtr hWnd, int nIndex);",
    "  [StructLayout(LayoutKind.Sequential)] private struct RECT { public int L, T, R, B; }",
    "  [StructLayout(LayoutKind.Sequential)] private struct GUITHREADINFO { public int cbSize, flags; public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret; public RECT rcCaret; }",
    "  private static volatile bool _stop = false;",
    "  private static volatile bool _isPw = false;",
    "  private static int _pwClearStreak = 0;",
    "  private static readonly object _pwLock = new object();",
    "  private static readonly object _lk = new object();",
    "  private static void Emit(string s) { lock (_lk) { try { Console.WriteLine(s); Console.Out.Flush(); } catch { _stop = true; } } }",
    "  private static void SetPw(bool v) {",
    "    string msg = null;",
    "    lock (_pwLock) {",
    "      if (v) { _pwClearStreak = 0; if (!_isPw) { _isPw = true; msg = \"{\\\"t\\\":\\\"pw\\\",\\\"v\\\":true}\"; } }",
    "      else if (_isPw) { if (++_pwClearStreak >= 2) { _pwClearStreak = 0; _isPw = false; msg = \"{\\\"t\\\":\\\"pw\\\",\\\"v\\\":false}\"; } }",
    "    }",
    "    if (msg != null) Emit(msg);",
    "  }",
    "  private static bool IsClassicEditClass(string cls) {",
    "    if (string.IsNullOrEmpty(cls)) return false;",
    "    string lo = cls.ToLowerInvariant();",
    "    return lo == \"edit\" || lo.StartsWith(\"richedit\") || lo == \"tedit\" || lo == \"tmaskedit\" || lo == \"wedit\" || (lo.StartsWith(\"thunder\") && lo.Contains(\"textbox\"));",
    "  }",
    "  private static bool ClassicWin32IsPassword() {",
    "    try {",
    "      IntPtr fg = GetForegroundWindow(); if (fg == IntPtr.Zero) return false;",
    "      uint dummy; uint tid = GetWindowThreadProcessId(fg, out dummy); if (tid == 0) return false;",
    "      var info = new GUITHREADINFO(); info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));",
    "      if (!GetGUIThreadInfo(tid, ref info) || info.hwndFocus == IntPtr.Zero) return false;",
    "      var sb = new System.Text.StringBuilder(128);",
    "      int n = GetClassNameW(info.hwndFocus, sb, sb.Capacity); if (n <= 0) return false;",
    "      if (!IsClassicEditClass(sb.ToString(0, n))) return false;",
    "      int style = GetWindowLongW(info.hwndFocus, -16);",
    "      return (style & 0x0020) != 0 && (style & 0x0004) == 0;",
    "    } catch { return false; }",
    "  }",
    "  private static bool ElementIsRealPassword(AutomationElement el) {",
    "    if (el == null) return false;",
    "    try {",
    "      if (!el.Current.IsPassword) return false;",
    "      if (el.Current.ControlType != ControlType.Edit) return false;",
    "      var rc = el.Current.BoundingRectangle;",
    "      if (rc.IsEmpty || double.IsNaN(rc.Height)) return false;",
    "      return rc.Height >= 8.0 && rc.Height <= 140.0;",
    "    } catch { return false; }",
    "  }",
    "  private static IntPtr _lastFg = IntPtr.Zero;",
    "  private static IntPtr _lastFocus = IntPtr.Zero;",
    "  private static void PollFocus(bool forceUia) {",
    "    try {",
    "      IntPtr fg = GetForegroundWindow();",
    "      IntPtr focusHwnd = IntPtr.Zero;",
    "      if (fg != IntPtr.Zero) {",
    "        uint dummy; uint tid = GetWindowThreadProcessId(fg, out dummy);",
    "        if (tid != 0) {",
    "          var info = new GUITHREADINFO(); info.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));",
    "          if (GetGUIThreadInfo(tid, ref info)) focusHwnd = info.hwndFocus;",
    "        }",
    "      }",
    "      if (focusHwnd != IntPtr.Zero) {",
    "        var sb = new System.Text.StringBuilder(128);",
    "        int n = GetClassNameW(focusHwnd, sb, sb.Capacity);",
    "        if (n > 0 && IsClassicEditClass(sb.ToString(0, n))) {",
    "          int style = GetWindowLongW(focusHwnd, -16);",
    "          if ((style & 0x0020) != 0 && (style & 0x0004) == 0) { lock (_pwLock) { _lastFg = fg; _lastFocus = focusHwnd; } SetPw(true); return; }",
    "        }",
    "      }",
    "      bool shouldCheck;",
    "      lock (_pwLock) {",
    "        bool changed = fg != _lastFg || focusHwnd != _lastFocus;",
    "        _lastFg = fg; _lastFocus = focusHwnd;",
    "        shouldCheck = changed || forceUia || _isPw;",
    "      }",
    "      if (!shouldCheck) return;",
    "      SetPw(ElementIsRealPassword(AutomationElement.FocusedElement));",
    "    } catch { SetPw(false); }",
    "  }",
    "  public static void Run(int ppid, int[] vks) {",
    "    try { Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.AboveNormal; } catch {}",
    "    var tIn = new Thread(() => { try { while (!_stop) { if (Console.In.ReadLine() == null) break; } } catch {} _stop = true; });",
    "    tIn.IsBackground = true; tIn.Start();",
    "    var tUia = new Thread(() => {",
    "      AutomationFocusChangedEventHandler h = null;",
    "      try { h = (s, e) => { if (_stop) return; try { if (ClassicWin32IsPassword()) { SetPw(true); return; } SetPw(ElementIsRealPassword(s as AutomationElement)); } catch { PollFocus(true); } }; Automation.AddAutomationFocusChangedEventHandler(h); } catch {}",
    "      PollFocus(true);",
    "      int uiaTick = 0;",
    "      while (!_stop) { Thread.Sleep(450); if (_stop) break; PollFocus(++uiaTick % 5 == 0); }",
    "      try { if (h != null) Automation.RemoveAutomationFocusChangedEventHandler(h); } catch {}",
    "    });",
    "    tUia.IsBackground = true; tUia.SetApartmentState(ApartmentState.MTA); tUia.Start();",
    "    bool[] prev = new bool[vks.Length];",
    "    bool[] sentHold = new bool[vks.Length];",
    "    for (int i = 0; i < vks.Length; i++) prev[i] = (GetAsyncKeyState(vks[i]) & 0x8000) != 0;",
    "    bool pL = (GetAsyncKeyState(0x01) & 0x8000) != 0, pR = (GetAsyncKeyState(0x02) & 0x8000) != 0;",
    "    Emit(\"{\\\"t\\\":\\\"ready\\\"}\");",
    "    int ticks = 0;",
    "    while (!_stop) {",
    "      Thread.Sleep(10);",
    "      if (_stop) break;",
    "      bool cL = (GetAsyncKeyState(0x01) & 0x8000) != 0, cR = (GetAsyncKeyState(0x02) & 0x8000) != 0;",
    "      if (cL != pL || cR != pR) { pL = cL; pR = cR; Emit(\"{\\\"t\\\":\\\"m\\\",\\\"l\\\":\" + (cL ? \"1\" : \"0\") + \",\\\"r\\\":\" + (cR ? \"1\" : \"0\") + \"}\"); }",
    "      bool pw = _isPw;",
    "      for (int i = 0; i < vks.Length; i++) {",
    "        short st = GetAsyncKeyState(vks[i]);",
    "        bool down = (st & 0x8000) != 0;",
    "        bool pressedSince = (st & 0x0001) != 0;",
    "        if (!prev[i] && down) {",
    "          prev[i] = true;",
    "          if (!pw) { sentHold[i] = true; Emit(\"{\\\"t\\\":\\\"k\\\",\\\"vk\\\":\" + vks[i] + \",\\\"h\\\":1}\"); }",
    "        } else if (!prev[i] && !down && pressedSince) {",
    "          if (!pw) Emit(\"{\\\"t\\\":\\\"k\\\",\\\"vk\\\":\" + vks[i] + \"}\");",
    "        } else if (prev[i] && !down) {",
    "          prev[i] = false;",
    "          if (sentHold[i]) { sentHold[i] = false; if (!pw) Emit(\"{\\\"t\\\":\\\"ku\\\",\\\"vk\\\":\" + vks[i] + \"}\"); }",
    "        } else if (prev[i] && down && pw && sentHold[i]) {",
    "          sentHold[i] = false;",
    "        }",
    "      }",
    "      if (++ticks >= 75) { ticks = 0; if (ppid > 0) { try { using (var p = Process.GetProcessById(ppid)) { if (p == null || p.HasExited) _stop = true; } } catch { _stop = true; } } }",
    "    }",
    "  }",
    "}",
    "\"@",
    "Add-Type -TypeDefinition $src -ReferencedAssemblies @('UIAutomationClient', 'UIAutomationTypes', 'WindowsBase')",
    "$src = $null; [GC]::Collect()",
    `[TpPetInput]::Run(${parentPid}, [int[]]@(${vkList}))`,
  ].join("\n");
}

export class DeskPetInputMonitor {
  private child: ChildProcess | null = null;
  private buffer = "";
  private running = false;
  private readyFlag = false;
  private rawInputFlag = false;
  private lastPassword = false;
  private startSeq = 0;
  private inputEnabled = true;
  private topmostHwnds: string[] = [];
  private restartTimer: NodeJS.Timeout | null = null;
  private readyAt = 0;
  private crashCount = 0;
  private elevatedWanted = false;
  private elevatedSeq = 0;
  private elevated: ElevatedInputState = "off";
  private pipeServer: net.Server | null = null;
  /** 提权监听进程的连接。有它时普通监听进程不运行。 */
  private socket: net.Socket | null = null;

  constructor(
    private readonly onEvent: (event: DeskPetInputEvent) => void,
    private readonly onElevated: (state: ElevatedInputState) => void = () => undefined,
    private readonly launchElevated: (args: string[]) => Promise<"ok" | "denied" | "failed"> = launchElevatedHelper,
  ) {}

  get elevatedState(): ElevatedInputState {
    return this.elevated;
  }

  private setElevatedState(state: ElevatedInputState): void {
    if (this.elevated === state) return;
    this.elevated = state;
    this.onElevated(state);
  }

  /** 前台是管理员程序时也要响应键鼠：另起一个提权的监听进程接替普通的。打开时系统会弹授权窗口。 */
  setElevated(wanted: boolean): void {
    if (this.elevatedWanted === wanted) return;
    this.elevatedWanted = wanted;
    if (wanted) {
      if (this.running) this.beginElevated();
      return;
    }
    const had = this.socket;
    this.closeElevated();
    // 刚被拒绝或没启动成功：留着这个结果给设置页显示
    if (this.elevated === "on" || this.elevated === "starting") this.setElevatedState("off");
    if (had && this.running) this.startNormal();
  }

  private closeElevated(): void {
    this.elevatedSeq++;
    this.pipeServer?.close();
    this.pipeServer = null;
    const socket = this.socket;
    this.socket = null;
    socket?.destroy();
  }

  private beginElevated(): void {
    this.closeElevated();
    const seq = this.elevatedSeq;
    const live = () => this.running && this.elevatedWanted && this.elevatedSeq === seq;
    const pipeName = `tokenpulse-input-${crypto.randomBytes(16).toString("hex")}`;
    const token = crypto.randomBytes(24).toString("hex");
    const fail = (state: "denied" | "failed") => {
      if (!live() || this.socket) return;
      this.closeElevated();
      this.setElevatedState(state);
    };
    const server = net.createServer((conn) => {
      let buffer = "", trusted = false;
      conn.setEncoding("utf8");
      conn.on("error", () => undefined);
      conn.on("data", (chunk: string) => {
        if (!live() || (this.socket && this.socket !== conn)) { conn.destroy(); return; }
        buffer += chunk;
        for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!trusted) {
            if (line !== token) { conn.destroy(); return; }
            trusted = true;
            continue;
          }
          if (!this.socket) {
            if (!line.startsWith('{"t":"ready"')) continue;
            this.socket = conn;
            this.pipeServer = null;
            server.close();
            this.dropChild();
          }
          this.handleLine(line);
          if (this.elevated !== "on") this.setElevatedState("on");
        }
        if (buffer.length > 8192) { buffer = ""; if (!trusted) conn.destroy(); }
      });
      conn.on("close", () => {
        if (this.socket !== conn) return;
        this.socket = null;
        this.releasePassword();
        this.readyFlag = this.rawInputFlag = false;
        if (!live()) return;
        // 中途断开：退回普通监听，不反复弹授权
        this.setElevatedState("failed");
        this.startNormal();
      });
    });
    server.on("error", () => fail("failed"));
    this.pipeServer = server;
    this.setElevatedState("starting");
    server.listen(`\\\\.\\pipe\\${pipeName}`, () => {
      if (!live()) return;
      void this.launchElevated([String(process.pid), TRACKED_VKS.join(","), pipeName, token]).then((result) => {
        if (result !== "ok") { fail(result); return; }
        setTimeout(() => fail("failed"), 40_000).unref();
      });
    });
  }

  private releasePassword(): void {
    if (!this.lastPassword) return;
    this.lastPassword = false;
    this.onEvent({ type: "password", active: false });
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed.startsWith('{"t":"ready"')) {
      this.readyFlag = true;
      this.readyAt = Date.now();
      try {
        const meta = JSON.parse(trimmed) as { raw?: unknown };
        this.rawInputFlag = meta.raw === 1 || meta.raw === true;
      } catch { this.rawInputFlag = false; }
      this.syncHelperConfig();
      return;
    }
    const ev = parseHelperLine(line);
    if (!ev) return;
    if (ev.type === "password") this.lastPassword = ev.active;
    this.onEvent(ev);
  }

  get active(): boolean {
    return this.running;
  }

  get ready(): boolean {
    return this.readyFlag;
  }

  get rawInput(): boolean {
    return this.rawInputFlag;
  }

  get passwordActive(): boolean {
    return this.lastPassword;
  }

  private sendCommand(cmd: string): void {
    if (this.socket) {
      if (this.socket.writable) this.socket.write(cmd + "\n");
      return;
    }
    const proc = this.child;
    if (!proc || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) return;
    try { proc.stdin.write(cmd + "\n"); } catch { /* ignore */ }
  }

  private syncHelperConfig(): void {
    this.sendCommand(this.inputEnabled ? "input 1" : "input 0");
    this.sendCommand(this.topmostHwnds.length ? `top ${this.topmostHwnds.join(" ")}` : "top");
  }

  /** 动态开关输入事件上报（关闭键鼠桌面或进极简模式时，仍可仅保留置顶守卫而不触发键鼠/UIA 开销）。 */
  setInputEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.inputEnabled === next) return;
    this.inputEnabled = next;
    if (!next && this.lastPassword) {
      this.lastPassword = false;
      this.onEvent({ type: "password", active: false });
    }
    this.sendCommand(next ? "input 1" : "input 0");
  }

  /** 注册需要原生 Win32 强制置顶守卫的窗口句柄（按底→顶顺序：pet、askWin、bubble；传空数组暂停置顶）。 */
  setTopmostHwnds(hwnds: string[]): void {
    const clean = hwnds.filter((h) => /^\d+$/.test(h) && h !== "0");
    const same = clean.length === this.topmostHwnds.length && clean.every((h, i) => h === this.topmostHwnds[i]);
    this.topmostHwnds = clean;
    if (!same) this.sendCommand(clean.length ? `top ${clean.join(" ")}` : "top");
  }

  /** 立即请求原生辅助进程执行一次无焦点 SetWindowPos(HWND_TOPMOST)。 */
  nudgeTopmost(): void {
    if (this.topmostHwnds.length) this.sendCommand(`top ${this.topmostHwnds.join(" ")}`);
  }

  start(): void {
    if (this.running) return;
    if (process.platform !== "win32") return;
    this.running = true;
    this.readyFlag = false;
    this.rawInputFlag = false;
    this.buffer = "";
    this.lastPassword = false;
    this.crashCount = 0;
    this.readyAt = 0;
    this.startNormal();
    if (this.elevatedWanted) this.beginElevated();
  }

  private startNormal(): void {
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    const seq = ++this.startSeq;

    void ensureNativeHelperExe().then((exePath) => {
      if (!this.running || this.startSeq !== seq) return;
      this.spawnHelper(exePath, seq);
    });
  }

  private spawnHelper(nativeExe: string | null, seq: number): void {
    const vkList = TRACKED_VKS.join(",");
    const proc = nativeExe
      ? spawn(nativeExe, [String(process.pid), vkList], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] })
      : spawn(
          resolvePowerShellExe(),
          [
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-ExecutionPolicy",
            "Bypass",
            "-EncodedCommand",
            Buffer.from(buildWindowsHelperScript(process.pid), "utf16le").toString("base64"),
          ],
          { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
        );
    this.child = proc;

    proc.stdin?.on("error", () => undefined);
    proc.stdout?.on("error", () => undefined);
    proc.stdout?.setEncoding("utf8");
    proc.stdout?.on("data", (chunk: string) => {
      if (!this.running || this.child !== proc) return;
      this.buffer += chunk;
      let nl = this.buffer.indexOf("\n");
      while (nl >= 0) {
        const line = this.buffer.slice(0, nl);
        this.buffer = this.buffer.slice(nl + 1);
        this.handleLine(line);
        nl = this.buffer.indexOf("\n");
      }
      if (this.buffer.length > 8192) this.buffer = "";
    });

    const cleanup = () => {
      if (this.child !== proc) return;
      this.child = null;
      const wasReadyFor = this.readyAt ? Date.now() - this.readyAt : 0;
      this.readyFlag = false;
      this.rawInputFlag = false;
      this.readyAt = 0;
      if (this.lastPassword) {
        this.lastPassword = false;
        this.onEvent({ type: "password", active: false });
      }
      // 若是被意外终止（如会话切换、安全软件短暂干预），在运行态下有限退避自动拉起，避免桌宠永久失联
      if (!this.running || this.startSeq !== seq) return;
      if (wasReadyFor >= 10_000) this.crashCount = 0;
      this.crashCount += 1;
      if (this.crashCount > 5) {
        this.running = false;
        return;
      }
      const delay = this.crashCount === 1 ? 1000 : this.crashCount === 2 ? 3000 : 8000;
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (!this.running || this.startSeq !== seq) return;
        void ensureNativeHelperExe().then((exePath) => {
          if (!this.running || this.startSeq !== seq) return;
          this.spawnHelper(exePath, seq);
        });
      }, delay);
      this.restartTimer.unref?.();
    };
    proc.on("error", cleanup);
    proc.on("exit", cleanup);
  }

  stop(): void {
    this.running = false;
    this.closeElevated();
    if (this.elevated === "on" || this.elevated === "starting") this.setElevatedState("off");
    this.dropChild();
  }

  /** 关掉普通监听进程（停止监听，或由提权的进程接替）。 */
  private dropChild(): void {
    this.startSeq++;
    this.readyFlag = false;
    this.rawInputFlag = false;
    this.readyAt = 0;
    this.crashCount = 0;
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    const proc = this.child;
    this.child = null;
    this.buffer = "";
    this.releasePassword();
    if (!proc) return;
    try {
      proc.stdin?.end();
    } catch { /* ignore */ }
    const timer = setTimeout(() => {
      try { if (!proc.killed && proc.exitCode === null) proc.kill(); } catch { /* ignore */ }
    }, 250);
    timer.unref?.();
    const clear = () => clearTimeout(timer);
    proc.once("exit", clear);
    proc.once("error", clear);
  }
}
