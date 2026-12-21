<?php

declare(strict_types=1);

use App\Controller\HomeController;
use App\Controller\MapController;
use App\Controller\MapLibreController;
use App\Controller\StationController;
use Symfony\Bridge\Twig\AppVariable;
use Symfony\Bundle\FrameworkBundle\Routing\AttributeRouteControllerLoader;
use Symfony\Component\DependencyInjection\Container;
use Symfony\Component\HttpFoundation\Request;
use Symfony\Component\HttpFoundation\RequestStack;
use Symfony\Component\Routing\Generator\UrlGenerator;
use Symfony\Component\Routing\Matcher\UrlMatcher;
use Symfony\Component\Routing\RequestContext;
use Symfony\Component\Routing\RouteCollection;
use Twig\Environment;
use Twig\Loader\FilesystemLoader;
use Twig\TwigFunction;

require dirname(__DIR__).'/vendor/autoload.php';

// php tests/StationDeepLinkTest.php — sans réseau ni cache Symfony.
$loader = new AttributeRouteControllerLoader();
$routes = new RouteCollection();
foreach ([HomeController::class, StationController::class, MapController::class, MapLibreController::class] as $class) {
    $routes->addCollection($loader->load($class));
}
$context = new RequestContext();
$router = new UrlGenerator($routes, $context);
$matcher = new UrlMatcher($routes, $context);
$container = new Container();
$container->set('router', $router);

foreach (['/carte' => 'app_map', '/maplibre' => 'app_maplibre'] as $path => $route) {
    $match = $matcher->match($path);
    if ($match['_route'] !== $route) {
        throw new RuntimeException($path);
    }
    [$class, $method] = explode('::', $match['_controller']);
    $controller = new $class();
    $controller->setContainer($container);
    foreach ([
        '' => '/',
        '?station=123&other=ignored' => '/?station=123',
        '?station=1062250686' => '/?station=1062250686',
        '?station=42&station=99' => '/',
        '?station=42&station=42' => '/',
        '?station&station=99' => '/',
        '?station=42&%73tation=%39%39' => '/',
        '?utm_source=test&%73tation=%30%34%32&diagVelo=1' => '/?station=042',
        '?other=x%26station%3D99&station=0' => '/?station=0',
        '?station=42%26station%3D99' => '/',
        '?%20station=42' => '/',
        '?station=' => '/',
        '?station=abc' => '/',
        '?station[]=123' => '/',
        '?station%5B0%5D=42' => '/',
        '?station[]=99&station=42' => '/?station=42',
        '?station=42&station%5B%5D=99' => '/?station=42',
    ] as $query => $expected) {
        $response = $controller->$method(Request::create($path.$query));
        if (301 !== $response->getStatusCode() || $response->getTargetUrl() !== $expected) {
            throw new RuntimeException($path.$query);
        }
    }
}

$twig = new Environment(new FilesystemLoader(dirname(__DIR__).'/templates'), ['strict_variables' => true]);
$twig->addFunction(new TwigFunction('path', $router->generate(...)));
$twig->addFunction(new TwigFunction('asset', static fn ($path) => '/'.$path));
$twig->addFunction(new TwigFunction('importmap', static fn () => ''));
$app = new AppVariable();
$app->setEnvironment('prod');
$stack = new RequestStack();
$app->setRequestStack($stack);
$twig->addGlobal('app', $app);

$render = static function (string $url, string $template, array $data) use ($stack, $matcher, $twig) {
    $request = Request::create($url);
    $request->attributes->add($matcher->match($request->getPathInfo()));
    $stack->push($request);
    $html = $twig->render($template, $data);
    $stack->pop();

    return Dom\HTMLDocument::createFromString($html, LIBXML_NOERROR, 'UTF-8');
};

$list = $render('/stations', 'station/index.html.twig', [
    'stations' => [[
        'id' => 1062250686, 'name' => 'Station', 'address' => '', 'bikes' => 1,
        'docks' => 2, 'rentalStatus' => '', 'returnStatus' => '',
    ]],
    'currentPage' => 1, 'totalPages' => 1,
]);
$link = $list->querySelector('.station-card a')?->getAttribute('href');
if ('/?station=1062250686' !== $link) {
    throw new RuntimeException('Lien de la liste incorrect');
}
$map = $render($link.'&utm_source=test', 'map_libre/index.html.twig', ['stationSnapshot' => ['stations' => []]]);
$canonical = $map->querySelectorAll('head link[rel="canonical"]');
if (1 !== $canonical->length || 'https://velib-tracker.fr/' !== $canonical->item(0)->getAttribute('href')) {
    throw new RuntimeException('Canonique incorrecte');
}

echo "OK : redirections 301, lien direct et canonique de production.\n";
