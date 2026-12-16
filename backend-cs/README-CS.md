# Backend C# (chuyen dan tu Node)

Cach hoat dong: backend C# la "cong vao". API nao da viet bang C# thi C# tra loi,
API nao chua viet thi tu chuyen tiep sang backend Node (bien `ReverseProxy__Clusters__node__Destinations__d1__Address`).
Chuyen xong module nao thi them module do trong `Endpoints/` va goi trong `Program.cs`.

## Chay thu tren may
    cd backend-cs
    powershell -ExecutionPolicy Bypass -File .\run-local.ps1

Kiem tra:
- http://localhost:5080/healthz            -> {"ok":true}
- http://localhost:5080/api/cs/health      -> ket noi DB (gio VN)
- http://localhost:5080/api/cs/whoami      -> can header Authorization: Bearer <token>
- http://localhost:5080/api/public/...     -> duoc chuyen tiep sang Node

## Bien moi truong (giong backend Node)
DB_SERVER, DB_PORT, DB_DATABASE, DB_USER, DB_PASSWORD, DB_ENCRYPT, DB_TRUST_SERVER_CERTIFICATE,
JWT_SECRET (phai TRUNG voi Node thi token cu moi dung duoc), CORS_ORIGINS (danh sach, cach nhau dau phay),
ReverseProxy__Clusters__node__Destinations__d1__Address (dia chi backend Node).

## Deploy Render/Railway
Dung Dockerfile trong `Fuku.Api/` (root directory = backend-cs/Fuku.Api). Health check path: `/healthz`.
