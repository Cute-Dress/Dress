# 📋 EXIF 是什么？

## 简介

**EXIF**（Exchangeable Image File Format）是嵌入在图片文件中的一份"数字档案"。  
每次你用手机或相机拍照，设备会自动把拍摄时的各种信息记录进去——包括你**在哪里拍**、**用什么设备拍**、**什么时候拍**。

除了 EXIF 本身，图片还可能携带 **IPTC**、**XMP** 等元数据格式，同样能存储位置和个人信息。  

照片提交准则和常用元数据清理方法请查看 [贡献准备](CONTRIBUTING.md)。

---

## 🔴 高度敏感

**这些字段会被本项目的工作流自动检测，发现即要求修正。**  

| 字段 | 说明 |
|---|---|
| `GPS:GPSLatitude` / `GPS:GPSLongitude` | 精确地理坐标，可定位到米级 |
| `GPS:GPSAltitude` | 海拔高度 |
| `GPS:GPSDateStamp` + `GPS:GPSTimeStamp` | 精确拍摄时刻（结合坐标可还原行踪）|
| `GPS:GPSSpeed` / `GPS:GPSTrack` / `GPS:GPSImgDirection` | 移动速度、方向 |
| `IPTC:City` / `IPTC:Country` / `IPTC:Sub-location` / `IPTC:Province-State` | 文字形式的拍摄地址 |
| `XMP-photoshop:City` / `XMP-photoshop:Country` / `XMP-photoshop:State` | Photoshop/Lightroom 写入的地址 |
| `XMP-iptcCore:CreatorWorkEmail` | Creator's work email |
| `XMP-iptcCore:CreatorWorkTelephone` | 创作者电话 |
| `XMP-iptcCore:CreatorCity` / `CreatorCountry` / `CreatorPostalCode` | 创作者通讯地址 |

---

## 🟠 较敏感

**这些字段不会导致 PR 被拒，但建议留意——尤其是序列号类信息可以跨图片追踪到同一台设备。**  

| 字段 | 说明 |
|---|---|
| `EXIF:BodySerialNumber` / `EXIF:CameraSerialNumber` | 设备序列号，可跨图追踪 |
| `EXIF:LensSerialNumber` | 镜头序列号 |
| `EXIF:Artist` / `XMP-dc:Creator` | 拍摄者/创作者姓名 |
| `MakerNotes:FaceName` / `XMP-mwg-rs:PersonInImageName` | 相机人脸识别绑定的人名 |

---

## 🟡 低度敏感

**通常对隐私影响较小，本项目不拦截，保留这些信息是可以接受的。**  

| 字段 | 说明 |
|---|---|
| `EXIF:DateTimeOriginal` | 拍摄时间（无位置时风险较低） |
| `EXIF:Make` / `EXIF:Model` | 相机/手机品牌型号 |
| `EXIF:Software` | 后期处理软件 |
| `EXIF:FNumber` / `EXIF:ExposureTime` / `EXIF:ISO` | 光圈、快门、感光度等摄影参数 |
| `EXIF:Copyright` | 版权声明 |

---

## 🔍 如何自查

检查仅针对本次 PR 新增或内容变化的图片，不扫描未涉及的历史图片；已有图片只改名且内容不变时，跳过元数据和大小检查。普通拍摄参数仍允许保留。

提交前可用以下命令查看图片中是否残留当前检查器禁止的高敏感信息：

```bash
# 安装 exiftool
# macOS:   brew install exiftool
# Ubuntu:  sudo apt install libimage-exiftool-perl
# Windows: https://exiftool.org/

# 检查单张图片
exiftool -config '' -G1 -Warning -Error \
  -GPS:GPSLatitude -GPS:GPSLongitude -GPS:GPSAltitude \
  -GPS:GPSDateStamp -GPS:GPSTimeStamp -GPS:GPSSpeed -GPS:GPSTrack -GPS:GPSImgDirection \
  -IPTC:City -IPTC:Country-PrimaryLocationName -IPTC:Sub-location -IPTC:Province-State \
  -XMP-photoshop:City -XMP-photoshop:Country -XMP-photoshop:State \
  -XMP-iptcCore:CreatorWorkEmail -XMP-iptcCore:CreatorWorkTelephone \
  -XMP-iptcCore:CreatorCity -XMP-iptcCore:CreatorCountry -XMP-iptcCore:CreatorPostalCode \
  your_photo.jpg

# 应确认没有上述敏感字段，且文件能正常解析；没有输出本身不保证检查成功。
```

### 主动清理元数据
```bash
# 广泛清理 EXIF/XMP/IPTC，但保留方向与 ICC 色彩配置
exiftool -config '' -all= -tagsFromFile @ -Orientation -ICC_Profile \
  -o cleaned_photo.jpg your_photo.jpg
```

不同格式的可写元数据范围不同，此命令不保证清除所有信息。请在清理后重新自查，并确认图片方向、颜色和内容符合预期；不要仅凭命令退出成功就认为敏感信息已全部删除。

在 PR 评论 `/auto-fix` 可主动请求更广的元数据清理和超限图片压缩，清理范围可以大于检查禁止的字段范围。自动清理保留方向和 ICC 色彩配置；重新压缩可能影响画质或显示效果，请在合并前核对结果。流程会在推送前按同一敏感字段规则及 1 MiB 大小限制验证，验证失败不推送半修复结果。

检查仅允许已确认的 `MicrosoftPhoto` 命名空间 URI 修复警告继续解析，仍会检测敏感字段；未知警告或解析错误仍报告“检查未完成”，不应使用忽略所有 warning 的方式绕过。

---

## 📖 延伸阅读

如果你对 EXIF 感兴趣，可以通过以下资源深入了解：  

- [ExifTool 官方文档](https://exiftool.org/)
- [EXIF（维基百科）](https://en.wikipedia.org/wiki/Exif)
