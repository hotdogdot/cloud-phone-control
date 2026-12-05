# hotdog. — แอป Android

แอปต้นแบบสำหรับแชร์จอ Android ให้เว็บที่จับคู่ ใช้ `MediaProjection` และต้องกดอนุญาตบน Android ก่อนแชร์ทุกครั้ง มีปุ่มหยุดในแอป และในแจ้งเตือนเมื่อระบบอนุญาตให้แสดงแจ้งเตือน

[ดาวน์โหลด APK รุ่นทดสอบ](https://cloud-phone-control.vercel.app/downloads/hotdog.apk)

## Build บน Windows

ใช้ JDK 17, Android SDK platform `android-36` และ Build Tools `35.0.0` ที่ติดตั้งไว้แล้ว รันจากโฟลเดอร์นี้:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\build.ps1
```

ผลลัพธ์: [`build/hotdog.apk`](build/hotdog.apk) (APK ทดสอบ เซ็นด้วย debug key รองรับ Android 9 ขึ้นไป) ใช้ `-Sdk` และ `-Jdk` ระบุที่อยู่เองได้ถ้าเครื่องตั้งค่าไม่ตรงกัน

ดูวิธีรันเซิร์ฟเวอร์และจับคู่ใน [คู่มือโปรเจกต์](../../README.md#ต้นแบบแชร์จอจริง)
