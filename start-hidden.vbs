Option Explicit

Dim fso, shell, dir, lockFile, stopFile, nodeExe, cmd, pid

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

dir = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = dir
lockFile = dir & "\bot.lock"
stopFile = dir & "\stop.flag"

If fso.FileExists(lockFile) Then
  pid = Trim(fso.OpenTextFile(lockFile, 1).ReadAll())
  If pid <> "" And ProcessExists(pid) Then
    MsgBox "WARP AutoContinue уже запущен (PID " & pid & ").", 64, "WARP AutoContinue"
    WScript.Quit 0
  End If
  On Error Resume Next
  fso.DeleteFile lockFile, True
  On Error GoTo 0
End If

If fso.FileExists(stopFile) Then
  On Error Resume Next
  fso.DeleteFile stopFile, True
  On Error GoTo 0
End If

nodeExe = "C:\Program Files\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"

cmd = """" & nodeExe & """ """ & dir & "\bot.mjs"""
shell.Run cmd, 0, False

Function ProcessExists(pid)
  Dim wmi, procs
  ProcessExists = False
  On Error Resume Next
  Set wmi = GetObject("winmgmts:\\.\root\cimv2")
  Set procs = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE ProcessId=" & CLng(pid))
  If Err.Number = 0 Then ProcessExists = (procs.Count > 0)
  On Error GoTo 0
End Function
