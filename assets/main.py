from PIL import Image
import os
catigories = [
    ["БРОВИ(Ж)", 173],
    ["БРОВИ(М)", 302],
    ["ВОЛОСЫ(М)", 302],
    ["ВОЛОСЫ(Ж)", 173],
    ["ГЛАЗА(Ж)", 173],
    ["ГЛАЗА(М)", 302],
    ["НОС(М)", 302],
    ["НОС(Ж)", 173],
    ["ПОДБОРОДОК(Ж)", 173],
    ["ПОДБОРОДОК(М)", 302],
    ["РОТ(М)", 302],
    ["РОТ(Ж)", 173],
]

def remove_background(img, background_color=(255, 255, 255), tolerance=20):
    """Удаляет фон из изображения, делая пиксели близкие к background_color прозрачными."""
    img = img.convert("RGBA")
    data = img.getdata()

    new_data = []
    for r, g, b, a in data:
        if abs(r - background_color[0]) <= tolerance and \
                abs(g - background_color[1]) <= tolerance and abs(b - background_color[2]) <= tolerance:
            new_data.append((r, g, b, 0))  # прозрачный
        else:
            new_data.append((r, g, b, a))

    img.putdata(new_data)
    return img

for cat, max_val in catigories:
    for i in range(1, max_val + 1):
        # Формируем имя файла
        if i < 10:
            suffix = f"00{i}"
        elif 10 <= i < 100:
            suffix = f"0{i}"
        else:
            suffix = f"{i}"

        prefix = "W" if max_val < 200 else "M"
        path = f"{cat}/FE{prefix}-{suffix}"

        try:
            img = Image.open(f"face_featuresBMP/{path}.bmp")
        except FileNotFoundError:
            print(f"Не найдено: {path}.bmp")
            continue

        output_dir = os.path.dirname(f"face_features/{path}.png")

        # Создать папку, если нет
        if not os.path.exists(output_dir):
            os.makedirs(output_dir)

        # Удаляем фон (предполагаем белый фон)
        img_no_bg = remove_background(img, background_color=(255, 255, 255), tolerance=20)

        # Сохраняем как PNG с прозрачностью
        img_no_bg.save(f"face_features/{cat}/{i}.png")