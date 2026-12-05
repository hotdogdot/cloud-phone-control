# hotdog. — แอป Android

แอปต้นแบบสำหรับแชร์จอ Android ให้เว็บที่จับคู่ ใช้ `MediaProjection` และต้องกดอนุญาตบน Android ก่อนแชร์ทุกครั้ง มีปุ่มหยุดในแอป และในแจ้งเตือนเมื่อระบบอนุญาตให้แสดงแจ้งเตือน

[ดาวน์โหลด APK 0.3](https://cloud-phone-control.vercel.app/downloads/hotdog.apk)

## สิทธิ์ในรุ่นทดสอบ

ตัวเชื่อมจัดการสิทธิ์แตะ/ปัด, Termux และส่งไฟล์แยกกันก่อนเริ่มแชร์:

- แตะ/ปัดใช้ root ที่ผู้ใช้อนุญาตบนเครื่อง และจับพิกัดจากจอ Android ที่แชร์อยู่
- จัดการโปรแกรมใช้ Termux 0.109 ขึ้นไป ต้องอนุญาต **Run commands in Termux** และเปิด `allow-external-apps = true` ใน Termux ตัวเชื่อมติดตั้งเฉพาะ helper ที่มากับ APK ไว้ใน `$HOME/.local/lib/hotdog-bridge/` ใช้ `flock` จาก `util-linux` ถ้ามี `~/hotdog/toolrj.py` และ Python จะเปิดไฟล์นี้ก่อน มิฉะนั้นใช้คำสั่ง `hotdog` ที่ติดตั้งไว้แล้ว ตัวจัดการติดตามและหยุดเฉพาะโปรเซสที่ตัวเองเปิดใน Termux
- ส่งไฟล์เข้า `Download/hotdog/` ขนาดไม่เกิน 500 MB ต่อไฟล์ ทั้งนี้ขึ้นอยู่กับพื้นที่ว่างบนเครื่อง แอปจะบันทึกเมื่อรับข้อมูลครบและจะไม่ติดตั้งหรือรันไฟล์ที่ส่งเข้าเครื่อง

ค่าเริ่มต้นของแอปคือ `https://cloud-phone-control.vercel.app` เปลี่ยนที่อยู่ได้เมื่อต้องการใช้ relay ของตัวเอง ผลการทำงานบน Redfinger/UgPhone ยังรอตรวจบนเครื่องจริง

## Build บน Windows

ใช้ JDK 17, Android SDK platform `android-36` และ Build Tools `35.0.0` ที่ติดตั้งไว้แล้ว รันจากโฟลเดอร์นี้:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\build.ps1
```

ผลลัพธ์: [`build/hotdog.apk`](build/hotdog.apk) (APK ทดสอบ เซ็นด้วย debug key รองรับ Android 9 ขึ้นไป) ใช้ `-Sdk` และ `-Jdk` ระบุที่อยู่เองได้ถ้าเครื่องตั้งค่าไม่ตรงกัน

ดูวิธีรันเซิร์ฟเวอร์และจับคู่ใน [คู่มือโปรเจกต์](../../README.md#ต้นแบบแชร์จอจริง)
