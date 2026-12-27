import { memo } from 'react';
import { Image, type ImageSourcePropType } from 'react-native';
import { FileText } from 'lucide-react-native';

// Locally bundled Microsoft Fluent Emoji (MIT). See assets/icons/LICENSE.
const sources: Record<string, ImageSourcePropType> = {
  'Календарь': require('../assets/icons/spiral-calendar.png'),
  'Блокнот': require('../assets/icons/notebook-with-decorative-cover.png'),
  'Книги': require('../assets/icons/books.png'),
  'Идея': require('../assets/icons/light-bulb.png'),
  'Самолёт': require('../assets/icons/airplane.png'),
  'Ворота тории': require('../assets/icons/shinto-shrine.png'),
  'Карта': require('../assets/icons/world-map.png'),
  'Поезд': require('../assets/icons/high-speed-train.png'),
  'Рюкзак': require('../assets/icons/backpack.png'),
  'Палатка': require('../assets/icons/camping.png'),
  'Горы': require('../assets/icons/sunrise-over-mountains.png'),
  'Дом': require('../assets/icons/house.png'),
  'Фотокамера': require('../assets/icons/camera-with-flash.png'),
  'Билет': require('../assets/icons/ticket.png'),
  'Метка': require('../assets/icons/round-pushpin.png'),
  'Велосипед': require('../assets/icons/bicycle.png'),
  'Ракета': require('../assets/icons/rocket.png'),
  'Папка': require('../assets/icons/file-folder.png'),
  'Заметка': require('../assets/icons/memo.png'),
  'План': require('../assets/icons/clipboard.png'),
  'Компьютер': require('../assets/icons/laptop.png'),
  'Письмо': require('../assets/icons/envelope.png'),
  'Учёба': require('../assets/icons/graduation-cap.png'),
  'Карандаш': require('../assets/icons/pencil.png'),
  'Палитра': require('../assets/icons/artist-palette.png'),
  'Кино': require('../assets/icons/film-frames.png'),
  'Кофе': require('../assets/icons/hot-beverage.png'),
  'Лапша': require('../assets/icons/steaming-bowl.png'),
  'Яблоко': require('../assets/icons/red-apple.png'),
  'Суши': require('../assets/icons/sushi.png'),
  'Сердце': require('../assets/icons/red-heart.png'),
  'Росток': require('../assets/icons/seedling.png'),
  'Сакура': require('../assets/icons/cherry-blossom.png'),
  'Искры': require('../assets/icons/sparkles.png'),
  'Звезда': require('../assets/icons/star.png'),
  'Планета': require('../assets/icons/globe-showing-europe-africa.png'),
};

export const icons = ['', ...Object.keys(sources)];

export default memo(function PageIcon({ icon, size }: { icon: string; size: number }) {
  return Object.hasOwn(sources, icon)
    ? <Image source={sources[icon]} style={{ width: size, height: size }} resizeMode="contain" fadeDuration={0} />
    : <FileText size={size * 0.9} color="#929391" strokeWidth={1.65} />;
});
