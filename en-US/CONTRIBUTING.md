## Photo Submission Criteria

- No stolen photos or unauthorized reposts.
- Cuteness Is All You Need.
- All genders welcome.

### Privacy Notice

To avoid accidentally leaking personal information, check that sensitive metadata (such as GPS tags in EXIF, XMP, or IPTC) has been handled properly before you push any photos. If you need to remove it, you can use one of the methods below:

The project automatically blocks high-sensitivity metadata such as GPS, address, and contact fields. See the [EXIF field guide](EXIF.md) for the exact scope and sensitivity levels.

> 1.Use [GIMP](https://www.gimp.org/downloads/)：Open GIMP and import the image you want to edit. Go to "File" > "Export As" and choose a format like JPEG. In the "Export Image" window, click on "Advanced Options". Uncheck the "Save EXIF data" option. Click "Export" to save the image without EXIF data.
> 
> 2.Use Command-Line Tool [ExifTool](https://exiftool.org/)：Open the command prompt (Windows) or terminal (Mac/Linux).Use the following command to delete most metadata while keeping orientation and ICC profile from the picture and save it as a new file:
> ```bash
> exiftool -config '' -all= -tagsFromFile @ -Orientation -ICC_Profile -o new_image.jpg image.jpg
> ```
> 3.Use Online Tools：Go to an online EXIF removal tool，Upload the image you want to edit. The website will automatically remove the metadata, and you can then download the processed image.(If you consider safety issues, please take other methods)
>
>*(If EXIF data still cannot be removed, you can use the /auto-fix command from the repository when merging your PR to remove it.)*

### Pay attention to photo size

To prevent excessive resource usage on GitHub, please check the photo size before uploading. If it exceeds `1MB`, you need to compress the image.

Compression methods are as follows:

> **Use an online tool:** Open any online image compression website, upload the image file you want to process, and the site will automatically compress it. Then, simply download the processed image. (If you have security concerns, please use alternative methods.)
>
> *(If the image size is still greater than 1MB after compression, you can use the repository's `/auto-fix` command when merging your PR to compress the image.)*