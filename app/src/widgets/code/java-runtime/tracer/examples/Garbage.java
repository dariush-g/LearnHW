record Point(int x, int y) {}

static List<Point> saved = new ArrayList<>();

void main() {
    Point a = new Point(1, 2);
    Point b = new Point(3, 4);
    a = b;
    saved.add(new Point(5, 6));
    report(saved.size());
    System.gc();
    System.out.println("same object: " + (a == b));
}

void report(int count) {
    String text = "saved: " + count;
    System.out.println(text);
}
