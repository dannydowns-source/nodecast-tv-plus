#Requires -Version 7.2
param([Parameter(Mandatory=$true)][string]$Directory)
$ErrorActionPreference='Stop'
$rsa=[System.Security.Cryptography.RSA]::Create(3072)
try{
 $req=[System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=NodeCast Enhanced',$rsa,[System.Security.Cryptography.HashAlgorithmName]::SHA256,[System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
 $san=[System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
 $san.AddDnsName('localhost')
 $san.AddDnsName($env:COMPUTERNAME)
 $san.AddIpAddress([System.Net.IPAddress]::Loopback)
 Get-NetIPAddress -AddressFamily IPv4 | Where-Object {$_.AddressState -eq 'Preferred' -and $_.IPAddress -notmatch '^(127\.|169\.254\.)'} | ForEach-Object {$san.AddIpAddress([System.Net.IPAddress]::Parse($_.IPAddress))}
 $req.CertificateExtensions.Add($san.Build())
 $req.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false,$false,0,$true))
 $cert=$req.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5),[DateTimeOffset]::UtcNow.AddYears(2))
 try{
 [IO.File]::WriteAllText((Join-Path $Directory 'server-key.pem'),$rsa.ExportPkcs8PrivateKeyPem())
 [IO.File]::WriteAllText((Join-Path $Directory 'server.pem'),$cert.ExportCertificatePem())
 $fingerprint=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($cert.RawData))
 [IO.File]::WriteAllText((Join-Path $Directory 'fingerprint.txt'),$fingerprint)
 Write-Host "Verify this SHA-256 fingerprint on your TV: $fingerprint"
 }finally{$cert.Dispose()}
}finally{$rsa.Dispose()}
