Option Explicit

Dim fso, shell, dir, lockFile, stopFile, pid, i, f

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

dir = fso.GetParentFolderName(WScript.ScriptFullName)
lockFile = dir & "\bot.lock"
stopFile = dir & "\stop.flag"

If Not fso.FileExists(lockFile) Then
  MsgBox "WARP AutoContinue не запущен.", 64, "WARP AutoContinue"
  WScript.Quit 0
End If

Set f = fso.CreateTextFile(stopFile, True)
f.WriteLine Now
f.Close

For i = 1 To 40
  WScript.Sleep 500
  If Not fso.FileExists(lockFile) Then
    MsgBox "WARP AutoContinue остановлен.", 64, "WARP AutoContinue"
    WScript.Quit 0
  End If
Next

pid = Trim(fso.OpenTextFile(lockFile, 1).ReadAll())
If pid <> "" Then
  shell.Run "taskkill.exe /PID " & pid & " /T /F", 0, True
End If
On Error Resume Next
fso.DeleteFile lockFile, True
fso.DeleteFile stopFile, True
On Error GoTo 0

MsgBox "WARP AutoContinue остановлен принудительно (PID " & pid & ").", 48, "WARP AutoContinue"
