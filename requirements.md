Opis projektu

Twoim zadaniem jest zbudowanie aplikacji webowej, która przetwarza pliki CAD (format STEP/STP) reprezentujące meble i na ich podstawie generuje instrukcje montażu w stylu IKEA - z wizualizacją 3D, rysunkami technicznymi 2D poszczególnych części oraz krokami montażu.

Wymagania funkcjonalne

1. Upload pliku STEP

Użytkownik powinien móc przesłać plik STEP/STP (do 50 MB) przez interfejs webowy. Po przesłaniu:

- Backend odbiera plik i przetwarza go za pomocą biblioteki CadQuery (opartej na OpenCASCADE)
- Z pliku STEP wyodrębniana jest geometria 3D - triangulacja (siatka trójkątów) do wyświetlenia w przeglądarce
- Frontend renderuje model 3D za pomocą Three.js (React Three Fiber)
- Postęp przetwarzania jest przesyłany do frontendu w czasie rzeczywistym przez Server-Sent Events (SSE)

Endpoint: POST /api/step/upload
Odpowiedź: Ztriangulowana geometria 3D (wierzchołki, normalne, indeksy) + metadane części

2. Podział na części (Parts Extraction)

Po załadowaniu modelu 3D, system powinien:

- Wyodrębnić poszczególne części (solidy) z pliku STEP
- Sklasyfikować je na kategorie: panele (duże płaskie elementy), łączniki (śruby, kołki, konfirmaty) i inne
- Wygenerować rysunki 2D (SVG) każdej części - rzut izometryczny w stylu IKEA
- Zgrupować identyczne małe części (np. 12 śrub tego samego typu → jeden rysunek z oznaczeniem "×12")

Endpoint: POST /api/step/parts-2d

Logika grupowania:

- Porównanie objętości i wymiarów z tolerancją 15%
- Jeden rysunek SVG na grupę, z informacją o liczności

3. Generowanie instrukcji montażu

Na podstawie wyodrębnionych części system generuje krokową instrukcję montażu:

- Każdy krok opisuje jedno połączenie (1-2 nowe części)
- Wcześniej zmontowane części są pokazywane jako kontekst (szary zarys)
- Dla każdego kroku generowany jest SVG z widokiem eksplodowanym pokazujący, które części i gdzie się łączą
- Do generowania sekwencji kroków wykorzystywany jest model AI (Google Gemini / OpenRouter) - na podstawie geometrii i zrzutu ekranu modelu

Endpoint: POST /api/step/assembly-analysis

Tryby pracy:

- preview_only=true - szybki podgląd pełnego mebla jako SVG (bez analizy kroków)
- preview_only=false - pełna analiza: klasyfikacja części, generowanie kroków montażu przez AI

  Struktura kroku montażu:
  {
  "stepNumber": 1,
  "title": "Montaż boku lewego",
  "description": "Połącz bok lewy (A) z dolną półką (B) za pomocą konfirmatów",
  "partIndices": [0, 5],
  "partRoles": { "0": "panel boczny", "5": "konfirmat" },
  "contextPartIndices": []
  }

Stack technologiczny

Warstwa
Technologia
Frontend
Next.js, React, TypeScript
Renderowanie 3D
Three.js, @react-three/fiber
Styling
Tailwind CSS, shadcn/ui
Backend
Python, FastAPI lub TypeScript, NestJS
Przetwarzanie CAD
CadQuery, OpenCASCADE lub odpowiedniki w TS
Generowanie SVG 2D
OpenCASCADE HLR (Hidden Line Removal) lub odpowiedniki w TS
AI (kroki montażu)
Google Gemini / OpenRouter API
Baza danych
PostgreSQL, Prisma ORM
Przechowywanie plików
S3-compatible storage, na początku wystarczy folder na dysku

Wskazówki techniczne

Układ współrzędnych

- Cały projekt używa konwencji Z-up (standard CAD)
- Kamera 3D: up=[0, 0, 1], pozycja z przodu-lewej strony (kąt w stylu IKEA)
- Rzut 2D SVG musi odpowiadać kątowi kamery 3D

Projekcja izometryczna IKEA

- Kierunek projekcji: (-1, -2, 0.5) - lewa ściana widoczna, widok z przodu, lekki skos z góry (~13°)

Streaming postępu (SSE)

- Backend przechowuje postęp w pamięci (in-memory store)
- Frontend nasłuchuje na GET /api/progress/{job_id}/stream
- Aktualizacje: procent wykonania, aktualny etap, komunikaty błędów

Etapy realizacji (sugerowana kolejność)

Etap 1: Upload i wizualizacja 3D

1. Endpoint do uploadu pliku STEP
2. Triangulacja geometrii (CadQuery → siatka trójkątów)
3. Komponent React z widokiem 3D (React Three Fiber)
4. Pasek postępu z SSE

Etap 2: Ekstrakcja i rysunki części

1. Wyodrębnienie solidów z pliku STEP
2. Klasyfikacja: panel vs. łącznik (na podstawie objętości/wymiarów)
3. Generowanie SVG 2D dla każdej części (HLR)
4. Grupowanie identycznych małych części

Etap 3: Instrukcja montażu

1. Integracja z API AI (Gemini/OpenRouter) - prompt z listą części + zrzutem ekranu
2. Generowanie SVG kroków montażu (nowe części + kontekst)
3. Widok instrukcji na frontendzie - karuzela kroków z rysunkami i opisami
4. Eksport do PDF

Kryteria akceptacji

- Użytkownik może przesłać plik STEP i zobaczyć model 3D w przeglądarce
- Postęp przetwarzania jest widoczny w czasie rzeczywistym
- System wyodrębnia i klasyfikuje części (panele, łączniki)
- Każda część ma wygenerowany rysunek 2D (SVG)
- Identyczne małe części są zgrupowane z oznaczeniem ilości
- Instrukcja montażu zawiera kroki z opisami i rysunkami
- Każdy krok skupia się na jednym połączeniu (1-2 nowe części)
- Wcześniej zmontowane części widoczne jako kontekst w kolejnych krokach
- Instrukcja jest eksportowalna do PDF

Materiały referencyjne

- Przykładowa instrukcja IKEA do analizy: https://drive.google.com/drive/u/2/folders/1ZJ57HmYv32gKdGML0YUEXL-OYjNyONq9
- Pliki STEP do testów: dostarczone osobno

Powodzenia! Jeśli masz pytania dotyczące wymagań lub architektury - pytaj śmiało.
