from yaml import safe_load


class YAMLLoader:
    def __init__(self, file_dir):
        self.file_dir = str(file_dir)
        self.data = {}

    def get(self) -> dict:
        with open(self.file_dir, 'r', encoding='utf-8') as file:
            self.data = safe_load(file) or {}
        return self.data
