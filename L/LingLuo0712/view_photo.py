from pathlib import Path
import webbrowser

photo = Path(__file__).resolve().with_name("LingLuo0712_photo1_clean.jpg")
webbrowser.open(photo.as_uri())
