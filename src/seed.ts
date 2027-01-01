import type { Block, Note, Snapshot } from './core';
import type { ShippedText } from './sync/merge';

type Line = [Block['type'], string, boolean?];
const notes: Snapshot['notes'] = {};
const createdAt = Date.now();
let order = 0;

function page(
  id: string, parentId: string | null, title: string, icon: string,
  lines: Line[], options: Pick<Partial<Note>, 'cover' | 'favorite'> = {},
) {
  notes[id] = {
    id, title, icon, parentId, order: order++, createdAt, updatedAt: createdAt,
    deletedAt: null, cover: '', favorite: false, ...options, blocks: blocks(id, lines),
  };
}

function blocks(id: string, lines: Line[]): Block[] {
  return lines.map(([type, text, checked], i) => ({
    id: id + '-' + i, type, text, ...(type === 'todo' ? { checked: !!checked } : {}),
  }));
}

// First launch only. These are regular editable pages, including the examples below.
page('weekly', null, 'Планы на неделю', 'Календарь', [
  ['h2', 'Главное'],
  ['todo', 'Выбрать фотографии для печати', true],
  ['todo', 'Закончить макет альбома'],
  ['todo', 'Забрать велосипед из мастерской'],
  ['h2', 'На выходных'],
  ['text', 'Субботнее утро оставить свободным. В воскресенье — прогулка у реки и обед с друзьями.'],
], { favorite: true });

page('travel', null, 'Путешествия', 'Самолёт', [
  ['text', 'Маршруты, любимые места и списки вещей для следующей поездки.'],
  ['h2', 'Куда ещё'],
  ['bullet', 'Север Италии на поезде'],
  ['bullet', 'Пешком вдоль португальского побережья'],
], { cover: 'forest' });

page('japan', 'travel', 'Поездка в Японию', 'Ворота тории', [
  ['text', '5–16 апреля  ·  Токио → Киото → Осака'],
  ['divider', ''],
  ['h2', 'Перед поездкой'],
  ['todo', 'Купить билеты в Токио и обратно', true],
  ['todo', 'Забронировать рёкан в Хаконе', true],
  ['todo', 'Заказать билеты в музей Гибли'],
  ['todo', 'Скачать карты для прогулок без интернета'],
  ['h2', 'Маршрут'],
  ['bullet', 'Токио, 5–8 апреля. Утром — рынок Цукидзи, вечером — улочки Янаки.'],
  ['bullet', 'Хаконе, 9 апреля. Прогулка у озера Аси и ночь в рёкане.'],
  ['bullet', 'Киото, 10–13 апреля. Бамбуковая роща на рассвете и сады Рёан-дзи.'],
  ['bullet', 'Осака, 14–16 апреля. Уличная еда и последний вечер у канала.'],
  ['quote', 'Оставить один день без плана. Взять камеру и сесть в первый попавшийся поезд.'],
], { cover: 'japan', favorite: true });

page('packing', 'japan', 'Список вещей', 'Рюкзак', [
  ['todo', 'Паспорт и страховка'],
  ['todo', 'Переходник для розеток'],
  ['todo', 'Камера, две карты памяти и зарядка'],
  ['todo', 'Лёгкая куртка и складной зонт'],
]);
page('places', 'japan', 'Места на карте', 'Метка', [
  ['h2', 'Токио'],
  ['bullet', 'Дзимботё — квартал букинистических магазинов. Найти старые карты города.'],
  ['bullet', 'Каппабаси — керамика и кухонные ножи.'],
  ['h2', 'Киото'],
  ['bullet', 'Тропа философа вдоль канала. Зайти в маленькие чайные по дороге.'],
]);
page('lisbon', 'travel', 'Лиссабон', 'Карта', [
  ['text', 'Вернуться в Алфаму с плёночной камерой. Вечером сесть на паром в Касильяш и посмотреть на город с другой стороны Тежу.'],
], { cover: 'dunes' });

page('projects', null, 'Проекты', 'Папка', [
  ['text', 'Сейчас в работе — фотокнига и небольшой сайт для неё.'],
]);
page('album', 'projects', 'Фотоальбом', 'Фотокамера', [
  ['h2', 'Первый тираж'],
  ['todo', 'Отобрать 24 кадра'],
  ['todo', 'Заказать образцы бумаги'],
  ['todo', 'Сверстать пробный разворот'],
]);
page('site', 'projects', 'Личный сайт', 'Компьютер', [
  ['text', 'Собрать фотографии по городам. К каждой серии добавить короткую историю и аудиозапись улицы.'],
]);
page('ideas', null, 'Идеи', 'Идея', [
  ['bullet', 'Серия снимков одной улицы в разное время года'],
  ['bullet', 'Карта книжных магазинов с местами для чтения'],
  ['bullet', 'Зин из старых проездных и билетов'],
]);
page('reading', null, 'Книжная полка', 'Книги', [
  ['h2', 'Прочитать'],
  ['todo', 'Дзюнъитиро Танидзаки — «Похвала тени»'],
  ['todo', 'Итало Кальвино — «Невидимые города»'],
  ['todo', 'Туве Янссон — «Летняя книга»', true],
]);
page('journal', null, 'Дневник', 'Блокнот', [
  ['h2', 'Воскресенье'],
  ['text', 'В городе выпал первый снег. По пути за хлебом свернул к набережной и доснял последнюю плёнку.'],
]);
page('guide', null, 'Как пользоваться', 'Росток', [
  ['text', 'Эти примеры можно менять и удалять. Новая заметка появляется в конце списка.'],
  ['h2', 'Дерево заметок'],
  ['text', 'Откройте меню страницы, чтобы добавить вложенную заметку или перенести всю ветку. Звёздочка добавляет страницу в избранное.'],
  ['h2', 'Редактор'],
  ['text', 'В пустой строке наберите /, чтобы выбрать заголовок, список, задачу или цитату.'],
  ['h2', 'Поиск'],
  ['text', 'Нажмите Ctrl + K или ⌘ + K на Mac. Поиск учитывает и названия, и текст.'],
  ['h2', 'Где мои данные?'],
  ['text', 'Заметки хранятся в этом приложении или браузере на этом устройстве. Удаление приложения или очистка данных сайта может стереть их.'],
  ['text', 'Если в настройках пространства есть раздел «Синхронизация», заметки можно держать одинаковыми на нескольких устройствах через ваш Google Drive.'],
  ['text', 'Резервную копию всё равно стоит сохранять: нажмите «Архив заметок» внизу боковой панели и выберите «Сохранить архив». При восстановлении записи добавляются как копии.'],
]);

// The guide as 1.0 shipped it; 1.1 to 1.3.2 added the paragraph about the archive.
const guide10: Line[] = [
  ['text', 'Эти примеры можно менять и удалять. Новая заметка появляется в конце списка.'],
  ['h2', 'Дерево заметок'],
  ['text', 'Откройте меню страницы, чтобы добавить вложенную заметку или перенести всю ветку. Звёздочка добавляет страницу в избранное.'],
  ['h2', 'Редактор'],
  ['text', 'В пустой строке наберите /, чтобы выбрать заголовок, список, задачу или цитату.'],
  ['h2', 'Поиск'],
  ['text', 'Нажмите Ctrl + K или ⌘ + K на Mac. Поиск учитывает и названия, и текст.'],
  ['h2', 'Где мои данные?'],
  ['text', 'Заметки хранятся в этом приложении или браузере на этом устройстве. Удаление приложения или очистка данных сайта может стереть их. Синхронизации между устройствами пока нет.'],
];

/**
 * Texts of example pages as earlier versions shipped them, per page. An install made before still
 * holds one: sync reads a page that shows one of them, or the current text, as untouched, so that it
 * takes the current text instead of sending the old one as an edit. When an example text changes, add
 * every text it had here: an install keeps the text of the version it was made with.
 * Check each one for this trap: can a person reach an older text from a newer one by an ordinary edit?
 * Then a page that shows it may be an edit, and taking the current text would undo it: mark it
 * `onlyUnchanged`, and it counts only on a page never changed since the install.
 */
export const earlier: Record<string, ShippedText[]> = {
  guide: [
    {
      title: 'Как пользоваться',
      blocks: blocks('guide', [
        ...guide10,
        ['text', 'Для резервной копии нажмите «Архив заметок» внизу боковой панели и выберите «Сохранить архив». При восстановлении записи добавляются как копии.'],
      ]),
    },
    // Deleting the archive paragraph from the 1.1 text gives exactly this one.
    { title: 'Как пользоваться', blocks: blocks('guide', guide10), onlyUnchanged: true },
  ],
};

export const seed: Snapshot = {
  notes, selectedId: 'japan', expanded: ['travel', 'japan', 'projects'],
};
