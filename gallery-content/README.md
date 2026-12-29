# Gallery content

The source texts of the first-party skills offered in the public gallery (**Library → Skills →
Public gallery**). Each folder under `skills/` is one skill, and the folder name is its gallery ID.

Nothing here is part of the app: these files are not packaged, installed or loaded by it. A gallery
publication carries its own copy of the text. A published version can't be changed, so an edit here
reaches the gallery only when it is published as a new version.

`tests/test_gallery_content.py` checks every folder against the gallery's content contract.
