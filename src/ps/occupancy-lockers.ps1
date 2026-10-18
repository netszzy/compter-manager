
$files = @([Console]::In.ReadToEnd() | ConvertFrom-Json) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }
if (-not ('CmRestartManager' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class CmRestartManager {
  [StructLayout(LayoutKind.Sequential)]
  public struct RM_UNIQUE_PROCESS { public int dwProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType; public uint AppStatus; public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint h, int flags, System.Text.StringBuilder key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint nFiles, string[] files, uint nApps, RM_UNIQUE_PROCESS[] apps, uint nSvc, string[] svcs);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint h, out uint needed, ref uint count, [In, Out] RM_PROCESS_INFO[] info, ref uint reasons);
  public static int[] Find(string[] files) {
    uint h; var key = new System.Text.StringBuilder(64);
    int rc = RmStartSession(out h, 0, key);
    if (rc != 0) throw new Exception("RmStartSession " + rc);
    try {
      rc = RmRegisterResources(h, (uint)files.Length, files, 0, null, 0, null);
      if (rc != 0) throw new Exception("RmRegisterResources " + rc);
      uint needed = 0, count = 0, reasons = 0;
      RM_PROCESS_INFO[] info = null;
      for (int i = 0; i < 5; i++) {
        rc = RmGetList(h, out needed, ref count, info, ref reasons);
        if (rc == 0) break;
        if (rc != 234) throw new Exception("RmGetList " + rc);
        count = needed; info = new RM_PROCESS_INFO[needed];
      }
      if (rc != 0) throw new Exception("RmGetList " + rc);
      var list = new List<int>();
      for (int i = 0; i < count; i++) list.Add(info[i].Process.dwProcessId);
      return list.ToArray();
    } finally { RmEndSession(h); }
  }
}
'@
}
$pids = @()
if ($files.Count -gt 0) { $pids = @([CmRestartManager]::Find([string[]]$files)) }
$lockers = @($pids | Sort-Object -Unique | ForEach-Object {
  $p = Get-Process -Id $_ -ErrorAction SilentlyContinue
  [pscustomobject]@{ pid = [int]$_; name = $(if ($p) { $p.ProcessName } else { $null }) }
})
[pscustomobject]@{ lockers = $lockers; checked = $files.Count } | ConvertTo-Json -Depth 4 -Compress
