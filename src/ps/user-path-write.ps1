
$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
$cur = $k.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
if ("$cur" -cne $env:CM_EXPECT) { [ordered]@{ ok = $false; reason = 'changed' } | ConvertTo-Json -Compress; return }
$kind = [Microsoft.Win32.RegistryValueKind]$env:CM_KIND
$k.SetValue('Path', $env:CM_VALUE, $kind)
$k.Close()
# 广播只是让已打开的会话尽快看到新值：它失败不能把"已经写成的新值"报成失败，否则记录与现场不一致。
$broadcast = $true
try {
if (-not ('CmEnvBroadcast' -as [type])) {
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class CmEnvBroadcast {
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
}
'@
}
$r = [UIntPtr]::Zero
[void][CmEnvBroadcast]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$r)
} catch { $broadcast = $false }
[ordered]@{ ok = $true; broadcast = $broadcast } | ConvertTo-Json -Compress
