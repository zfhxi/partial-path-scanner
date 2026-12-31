import unicodedata

from pypinyin import Style, lazy_pinyin


def is_chinese(char):
    if not char:
        return False
    try:
        return 'CJK' in unicodedata.name(char)
    except ValueError:
        return False


def get_first_letter_from_pinyin(text):
    first_letter = lazy_pinyin(text, style=Style.FIRST_LETTER)[0]
    return first_letter.upper()


def sort_list_by_pinyin(lst):
    return sorted(
        lst,
        key=lambda value: (
            ''.join(lazy_pinyin(value, style=Style.FIRST_LETTER)).casefold(),
            value.casefold(),
        ),
    )


def sort_list_mixedversion(lst):
    non_chinese_lst = []
    chinese_lst = []
    for x in lst:
        if is_chinese(x[0]):
            chinese_lst.append(x)
        else:
            non_chinese_lst.append(x)
    return sorted(non_chinese_lst, key=str.casefold) + sort_list_by_pinyin(chinese_lst)
