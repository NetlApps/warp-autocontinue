param(
    [string]$Target = 'wg_tunnel:db_secret'
)

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class CredNative {
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool CredReadW(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr cred);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags;
    public int Type;
    public string TargetName;
    public string Comment;
    public long LastWritten;
    public int CredentialBlobSize;
    public IntPtr CredentialBlob;
    public int Persist;
    public int AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }
}
"@

$ptr = [IntPtr]::Zero
if (-not [CredNative]::CredReadW($Target, 1, 0, [ref]$ptr)) {
    throw "CredRead failed for target '$Target': $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
}
try {
    $cred = [Runtime.InteropServices.Marshal]::PtrToStructure($ptr, [type][CredNative+CREDENTIAL])
    $bytes = New-Object byte[] $cred.CredentialBlobSize
    [Runtime.InteropServices.Marshal]::Copy($cred.CredentialBlob, $bytes, 0, $bytes.Length)
    [Console]::Out.Write([Text.Encoding]::UTF8.GetString($bytes))
}
finally {
    [CredNative]::CredFree($ptr)
}
