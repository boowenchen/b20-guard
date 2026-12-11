param([Parameter(Mandatory=$true)][string]$OutputDirectory, [Parameter(Mandatory=$true)][string]$SceneFile)
$ErrorActionPreference = 'Stop'
$webRoot = (Get-Item -LiteralPath $PSScriptRoot).FullName
$audioRoot = [IO.Path]::GetFullPath($OutputDirectory)
if (!$audioRoot.StartsWith($webRoot + [IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw 'Narration clips must be written under the local web workspace.'
}
[IO.Directory]::CreateDirectory($audioRoot) | Out-Null
Add-Type -AssemblyName System.Speech
$voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voice.SelectVoice('Microsoft Zira Desktop')
$voice.Rate = 1
$audio = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo 22050,([System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen),([System.Speech.AudioFormat.AudioChannel]::Mono)
$scenes = Get-Content -LiteralPath $SceneFile -Encoding utf8 -Raw | ConvertFrom-Json
try {
    for ($i = 0; $i -lt $scenes.Count; $i++) {
        for ($j = 0; $j -lt $scenes[$i].captions.Count; $j++) {
            $path = Join-Path $audioRoot ("clip-{0}-{1}.wav" -f $i, $j)
            $voice.SetOutputToWaveFile($path, $audio)
            $voice.Speak($scenes[$i].captions[$j].Replace('USDC', 'U S D C').Replace('RPC', 'R P C'))
            $voice.SetOutputToNull()
        }
    }
} finally {
    $voice.Dispose()
}
Write-Output 'English narration clips rendered with Microsoft Zira.'
