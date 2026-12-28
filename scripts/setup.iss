; The setup file for Windows, made with Inno Setup (https://jrsoftware.org).
; scripts/release.js calls it and hands over Version, From (the built app),
; Out (the folder for the result), Name (without .exe), Icon and Page.
;
; One click: it installs for this account only, so it needs no administrator,
; and opens Yinsi at the end. A newer one goes over the old one. Chats and
; settings are elsewhere (%APPDATA%\Yinsi App), and nothing here touches them.

[Setup]
; Windows knows the installed app by this number. It must never change.
AppId={{AEB08560-5D07-413F-BFEF-F8984DBE82BE}
AppName=Yinsi App
AppVersion={#Version}
AppVerName=Yinsi App
AppPublisher=Alex C.
AppPublisherURL={#Page}
VersionInfoVersion={#Version}
VersionInfoDescription=Setup for Yinsi App
AppCopyright=Copyright 2026 Alex C., FSL-1.1-ALv2
PrivilegesRequired=lowest
DefaultDirName={localappdata}\Programs\Yinsi App
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableFinishedPage=yes
ShowLanguageDialog=no
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
; An open Yinsi is asked to close, see CloseYinsi. Only one that doesn't is ended.
CloseApplications=force
RestartApplications=no
WizardStyle=modern dynamic
SetupIconFile={#Icon}
UninstallDisplayIcon={app}\YinsiApp.exe
Compression=lzma2/max
SolidCompression=yes
OutputDir={#Out}
OutputBaseFilename={#Name}

[Files]
Source: "{#From}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
; The id is the one Electron gives the app. Windows shows its notifications with it.
Name: "{autoprograms}\Yinsi App"; Filename: "{app}\YinsiApp.exe"; AppUserModelID: "electron.app.Yinsi App"

[Run]
Filename: "{app}\YinsiApp.exe"; Flags: nowait skipifsilent

[Messages]
ReadyLabel2b=Click Install. Yinsi opens as soon as it is done.%n%nIt is only for your account on this computer, so it needs no administrator. If you already have Yinsi App, your chats and settings stay.
ConfirmUninstall=Remove %1? Your chats, settings and shared files stay on this computer.

[Code]
function Exe: String;
begin
  Result := ExpandConstant('{app}\YinsiApp.exe');
end;

// Nobody may write to a program that runs.
function StillOpen: Boolean;
var
  F: TFileStream;
begin
  Result := False;
  if not FileExists(Exe) then Exit;
  try
    F := TFileStream.Create(Exe, fmOpenReadWrite or fmShareExclusive);
    F.Free;
  except
    Result := True;
  end;
end;

// Yinsi closes as with a click on the X, so it still writes down what it has to.
procedure CloseYinsi;
var
  Code, I: Integer;
begin
  if not StillOpen then Exit;
  Exec(Exe, '--close', '', SW_HIDE, ewWaitUntilTerminated, Code);
  for I := 1 to 40 do
    if StillOpen then Sleep(250);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  CloseYinsi;
  Result := '';
end;

// Windows can't delete a program that runs, and half of it would stay behind.
procedure CurUninstallStepChanged(Step: TUninstallStep);
begin
  if Step <> usUninstall then Exit;
  CloseYinsi;
  while StillOpen do
    if SuppressibleMsgBox('Yinsi App is still open. Close it, then click Retry.', mbError, MB_RETRYCANCEL, IDCANCEL) <> IDRETRY then Abort;
end;
